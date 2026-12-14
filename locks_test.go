package main

import "testing"

func TestNormalizedAdapterTargetEquivalence(t *testing.T) {
	for _, pair := range [][2]record{
		{{Service: Service{Adapter: "pve", URL: "https://PVE.invalid:8006/"}},
			{Service: Service{Adapter: "pve", URL: "https://pve.invalid:8006"}}},
		{{Service: Service{Adapter: "pve", URL: "https://pve.invalid:443/api2/json"}},
			{Service: Service{Adapter: "pve", URL: "https://pve.invalid"}}},
		{{Service: Service{Adapter: "fnos", URL: "http://NAS.invalid:80/ui"}},
			{Service: Service{Adapter: "fnos", URL: "http://nas.invalid"}}},
		{{Service: Service{Adapter: "ros", URL: "https://Router.invalid/rest/"}},
			{Service: Service{Adapter: "ros", URL: "https://router.invalid:443"}}},
		{{Service: Service{Adapter: "ros", URL: "https://router.invalid./rest"}},
			{Service: Service{Adapter: "ros", URL: "https://router.invalid"}}},
	} {
		if a, b := normalizedAdapterTarget(pair[0]), normalizedAdapterTarget(pair[1]); a != b {
			t.Errorf("targets differ: %q vs %q", a, b)
		}
	}
	rosPath := record{Service: Service{Adapter: "ros", URL: "https://router.invalid/proxy/rest"}}
	if got := normalizedAdapterTarget(rosPath); got != "https://router.invalid/proxy" {
		t.Errorf("ros proxy path target = %q", got)
	}
}

func TestLegacyLockMigration(t *testing.T) {
	pve := record{Service: Service{ID: "svc-pve", Adapter: "pve", URL: "https://pve.invalid:8006"}}
	peer := record{Service: Service{ID: "svc-peer", Adapter: "pve", URL: "https://PVE.invalid:8006/"}}
	fnos := record{Service: Service{ID: "svc-fnos", Adapter: "fnos", URL: "https://nas.invalid:5667"}}
	ros := record{Service: Service{ID: "svc-ros", Adapter: "ros", URL: "https://router.invalid/rest"}}
	container := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	st := state{
		Services: map[string]record{pve.ID: pve, peer.ID: peer, fnos.ID: fnos, ros.ID: ros},
		Locks: map[string]bool{
			"svc-pve/qemu/100":              true,
			"svc-peer/qemu/100":             true,
			"svc-fnos/docker/" + container:  true,
			"svc-ros/ros/interface/*a":      true,
			"svc-ros/ros/lease/*b":          true,
			"unknown/qemu/100":              true,
			"svc-pve/not-a-guest":           true,
			physicalLockKey(pve, "lxc/101"): true,
		},
	}
	if !st.migrateLocks() {
		t.Fatal("migration reported no change")
	}
	for _, key := range []string{
		pveLockKey(pve, "qemu", "100"),
		pveLockKey(peer, "qemu", "100"),
		fnosLockKey(fnos, container),
		rosLockKey(ros, "interface", "*A"),
		rosLockKey(ros, "lease", "*B"),
		physicalLockKey(pve, "lxc/101"),
		"unknown/qemu/100",
		"svc-pve/not-a-guest",
	} {
		if !st.Locks[key] {
			t.Errorf("missing lock %q in %v", key, st.Locks)
		}
	}
	if len(st.Locks) != 7 {
		t.Errorf("unexpected locks after migration: %v", st.Locks)
	}
	if st.migrateLocks() {
		t.Error("second migration should be a no-op for migrated keys")
	}
}

func TestDuplicateServiceCannotBypassLock(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	first := pveSample("token")
	first.URL = "https://PVE.invalid:8006/"
	one := readJSON[Service](t, request(t, h, "POST", "/api/services", first, 201))
	second := pveSample("token")
	second.Name = "PVE duplicate"
	two := readJSON[Service](t, request(t, h, "POST", "/api/services", second, 201))
	guest := func(id string) string {
		return "/api/services/" + id + "/pve/nodes/pve/qemu/100"
	}
	request(t, h, "PUT", guest(one.ID)+"/lock", map[string]bool{"locked": true}, 200)
	// The duplicate record, spelled differently, is bound by the same lock.
	request(t, h, "POST", guest(two.ID)+"/power",
		map[string]any{"action": "shutdown", "confirmed": true}, 409)
	request(t, h, "POST", guest(two.ID)+"/power",
		map[string]any{"action": "start"}, 409)
	// Deleting the record that created the lock keeps it while a peer remains.
	request(t, h, "DELETE", "/api/services/"+one.ID, nil, 204)
	request(t, h, "POST", guest(two.ID)+"/power",
		map[string]any{"action": "stop", "confirmed": true}, 409)
	// Unlocking through the peer requires confirmation, then works.
	request(t, h, "PUT", guest(two.ID)+"/lock", map[string]bool{"locked": false}, 400)
	request(t, h, "PUT", guest(two.ID)+"/lock",
		map[string]bool{"locked": false, "confirmed": true}, 200)
	if len(a.store.state.Locks) != 0 {
		t.Fatalf("locks remain after unlock: %v", a.store.state.Locks)
	}
}

func TestLockFollowsServiceAddressEdit(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	in := pveSample("token")
	svc := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	guest := "/api/services/" + svc.ID + "/pve/nodes/pve/qemu/100"
	request(t, h, "PUT", guest+"/lock", map[string]bool{"locked": true}, 200)
	in.URL = "https://other.invalid:8006"
	request(t, h, "PUT", "/api/services/"+svc.ID, in, 200)
	request(t, h, "POST", guest+"/power",
		map[string]any{"action": "shutdown", "confirmed": true}, 409)
}

func TestBackupGuestLockedParsing(t *testing.T) {
	a, _ := testApp(t)
	rec := record{Service: Service{ID: "svc", Adapter: "pve", URL: "https://pve.invalid:8006"}}
	if err := a.store.update(func(st *state) error {
		st.Services[rec.ID] = rec
		st.Locks[pveLockKey(rec, "qemu", "100")] = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for volID, want := range map[string]bool{
		"local:backup/vm/100/2026-12-10T00:00:00Z":                 true,
		"local:backup/vzdump-qemu-100-2026_12_10-00_00_00.vma.zst": true,
		"local:backup/vzdump-lxc-101.tar.zst":                      false,
		"pbs:backup/ct/101/now":                                    false,
		"local:backup/opaque-archive":                              true, // fail closed
	} {
		if got := a.backupGuestLocked(rec, volID); got != want {
			t.Errorf("backupGuestLocked(%q) = %v, want %v", volID, got, want)
		}
	}
}
