package app

import (
	"net"
	"net/url"
	"strconv"
	"strings"
)

// Core locks identify the physical adapter target, not the service record:
// creating a second service for the same device must not bypass a lock.
// Keys look like v2/<adapter>/<escaped normalized target>/<object>, where
// object is e.g. qemu/100 (PVE), docker/<id> (fnOS) or
// ros/interface/*A (RouterOS). Legacy keys were <service ID>/<object>.

func normalizedAdapterTarget(rec record) string {
	u, err := url.Parse(strings.TrimSpace(rec.URL))
	if err != nil || u.Hostname() == "" {
		return strings.ToLower(strings.TrimSpace(rec.URL))
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") || (scheme == "ssh" && port == "22") {
		port = ""
	}
	if port != "" {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	target := scheme + "://" + host
	// The PVE and fnOS clients only use scheme://host[:port]; any path is
	// ignored upstream, so it must not split one device into two targets.
	if rec.Adapter == "ros" {
		path := strings.TrimRight(u.Path, "/")
		path = strings.TrimSuffix(path, "/rest")
		target += path
	}
	return target
}

func physicalLockPrefix(rec record) string {
	return "v2/" + rec.Adapter + "/" + url.PathEscape(normalizedAdapterTarget(rec)) + "/"
}

func physicalLockKey(rec record, object string) string {
	return physicalLockPrefix(rec) + object
}

func pveLockKey(rec record, kind, vmid string) string {
	return physicalLockKey(rec, kind+"/"+vmid)
}

func fnosLockKey(rec record, container string) string {
	return physicalLockKey(rec, "docker/"+container)
}

func rosLockKey(rec record, kind, target string) string {
	return physicalLockKey(rec, "ros/"+kind+"/"+strings.ToUpper(target))
}

// legacyLockObject maps a pre-v2 key (<service ID>/<object>) to its object
// part when it belongs to rec and matches the adapter's object shape.
func legacyLockObject(rec record, key string) (string, bool) {
	object, ok := strings.CutPrefix(key, rec.ID+"/")
	if !ok {
		return "", false
	}
	switch rec.Adapter {
	case "pve":
		kind, vmid, found := strings.Cut(object, "/")
		if found && (kind == "qemu" || kind == "lxc") {
			if id, err := strconv.Atoi(vmid); err == nil && strconv.Itoa(id) == vmid {
				return object, true
			}
		}
	case "fnos":
		if id, found := strings.CutPrefix(object, "docker/"); found && fnosContainerID.MatchString(id) {
			return object, true
		}
	case "ros":
		rest, found := strings.CutPrefix(object, "ros/")
		if found {
			kind, target, found := strings.Cut(rest, "/")
			if found && target != "" {
				switch kind {
				case "interface", "filter", "nat", "mangle", "lease":
					return "ros/" + kind + "/" + strings.ToUpper(target), true
				}
			}
		}
	}
	return "", false
}

// migrateLocks rewrites legacy service-ID lock keys to physical-target keys.
// It reports whether anything changed. Keys that cannot be attributed to a
// known service are left untouched rather than silently dropped.
func (st *state) migrateLocks() bool {
	changed := false
	for key, locked := range st.Locks {
		if strings.HasPrefix(key, "v2/") {
			continue
		}
		id, _, found := strings.Cut(key, "/")
		if !found {
			continue
		}
		rec, ok := st.Services[id]
		if !ok {
			continue
		}
		object, ok := legacyLockObject(rec, key)
		if !ok {
			continue
		}
		delete(st.Locks, key)
		if locked {
			st.Locks[physicalLockKey(rec, object)] = true
		}
		changed = true
	}
	return changed
}

// hasAdapterPeer reports whether another service record points at the same
// physical adapter target as rec.
func (st *state) hasAdapterPeer(rec record) bool {
	target := normalizedAdapterTarget(rec)
	for _, other := range st.Services {
		if other.ID != rec.ID && other.Adapter == rec.Adapter &&
			normalizedAdapterTarget(other) == target {
			return true
		}
	}
	return false
}

// clearPhysicalLocks removes every lock for rec's physical target.
func (st *state) clearPhysicalLocks(rec record) {
	prefix := physicalLockPrefix(rec)
	for key := range st.Locks {
		if strings.HasPrefix(key, prefix) {
			delete(st.Locks, key)
		}
	}
}

// retargetLocks follows a service whose adapter address changed: locks move
// to the new physical target so editing the URL cannot shake them off. When
// a peer record still points at the old target the locks are copied, not
// moved, so the peer stays protected too.
func (st *state) retargetLocks(old, next record) {
	if old.Adapter != next.Adapter {
		if !st.hasAdapterPeer(old) {
			st.clearPhysicalLocks(old)
		}
		return
	}
	oldPrefix, newPrefix := physicalLockPrefix(old), physicalLockPrefix(next)
	if oldPrefix == newPrefix {
		return
	}
	keepOld := st.hasAdapterPeer(old)
	for key, locked := range st.Locks {
		if !strings.HasPrefix(key, oldPrefix) {
			continue
		}
		if locked {
			st.Locks[newPrefix+strings.TrimPrefix(key, oldPrefix)] = true
		}
		if !keepOld {
			delete(st.Locks, key)
		}
	}
}

// anyPhysicalLock reports whether any object on rec's physical target is
// locked. It is the fail-closed fallback when a mutation cannot be
// attributed to a specific object (e.g. an opaque backup volume ID).
func (s *store) anyPhysicalLock(rec record) bool {
	prefix := physicalLockPrefix(rec)
	s.mu.RLock()
	defer s.mu.RUnlock()
	for key, locked := range s.state.Locks {
		if locked && strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}
