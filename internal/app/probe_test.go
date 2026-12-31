package app

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// Seed the same cold cache as a restart, without running save-time checks.
func seedUnprobedServices(t *testing.T, a *app, services ...Service) {
	t.Helper()
	if err := a.store.update(func(st *state) error {
		for _, s := range services {
			if s.ID == "" {
				s.ID = randomID()
			}
			st.Services[s.ID] = record{Service: s, Revision: randomID()}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestProbeSingleServiceInMemory(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	seedUnprobedServices(t, a,
		Service{ID: "linux", Adapter: "linux", URL: "ssh://server.invalid", ProbeType: "tcp"},
		Service{ID: "web", Adapter: "none", URL: "https://web.invalid/health", ProbeType: "http"},
		Service{ID: "disabled", Adapter: "none", URL: "http://skip.invalid", ProbeType: "none"},
	)
	var tcp, web int
	a.dialTCP = func(_ context.Context, network, address string) (net.Conn, error) {
		tcp++
		if network != "tcp" || address != "server.invalid:22" {
			t.Errorf("unexpected TCP probe: %s %s", network, address)
		}
		conn, peer := net.Pipe()
		peer.Close()
		return conn, nil
	}
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		web++
		if r.Method != "GET" || r.URL.String() != "https://web.invalid/health" {
			t.Errorf("unexpected HTTP probe: %s %s", r.Method, r.URL)
		}
		w.WriteHeader(503)
	})
	before, err := os.Stat(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	probe := func(id string) Service {
		t.Helper()
		return readJSON[Service](t, request(t, h, "POST", "/api/services/"+id+"/probe", nil, 200))
	}
	for _, tc := range []struct {
		id, status string
		code       int
	}{{"linux", "online", 0}, {"web", "offline", 503}} {
		got := probe(tc.id)
		rec, _ := a.store.get(tc.id)
		if got.ID != tc.id || got.Probe == nil || got.Probe.Status != tc.status || got.Probe.HTTPStatus != tc.code ||
			got.Probe.CheckedAt.IsZero() || rec.Probe == nil || *rec.Probe != *got.Probe ||
			len(got.ProbeHistory) != 1 || got.ProbeHistory[0] != *got.Probe {
			t.Fatalf("unexpected probe response for %s: %+v", tc.id, got)
		}
	}
	if got := probe("disabled"); got.ID != "disabled" || got.Probe != nil || len(got.ProbeHistory) != 0 {
		t.Fatalf("disabled service was probed: %+v", got)
	}
	request(t, h, "POST", "/api/services/missing/probe", nil, 404)
	request(t, h, "POST", "/api/services/web/probe", map[string]string{"url": "https://other.invalid"}, 400)
	if tcp != 1 || web != 1 || a.notifyStates["web"].consecutiveFailures != 1 {
		t.Fatalf("unexpected probes: TCP=%d HTTP=%d notifications=%v", tcp, web, a.notifyStates)
	}
	after, err := os.Stat(a.store.path)
	if err != nil || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("single-service probe rewrote state.json")
	}
	if current, err := os.ReadFile(a.store.path); err != nil || !bytes.Equal(current, data) {
		t.Fatal("single-service probe changed state.json")
	}
}

func TestSaveAndMenuShareOneProbe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, _ := testApp(t)
		h := a.routes(nil)
		var calls atomic.Int32
		release := make(chan struct{})
		a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			<-release
			w.WriteHeader(503)
		})
		created := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("web", "https://web.invalid"), 201))
		synctest.Wait()
		path := "/api/services/" + created.ID + "/probe"
		response := httptest.NewRecorder()
		go h.ServeHTTP(response, httptest.NewRequest("POST", path, nil))
		synctest.Wait()
		close(release)
		a.tasks.Wait()
		synctest.Wait()
		joined := readJSON[Service](t, response)
		if joined.Probe == nil || joined.Probe.Status != "offline" || len(joined.ProbeHistory) != 1 {
			t.Fatalf("concurrent request did not receive the save-time probe: %+v", joined)
		}
		// A fast server can finish the save-time check before the browser sends its POST.
		got := readJSON[Service](t, request(t, h, "POST", path, map[string]bool{"if_pending": true}, 200))
		if calls.Load() != 1 || len(got.ProbeHistory) != 1 || a.notifyStates[created.ID].consecutiveFailures != 1 {
			t.Fatal("one save counted as multiple failed probes")
		}
		request(t, h, "POST", path, nil, 200)
		if calls.Load() != 2 {
			t.Fatal("an explicit probe did not refresh the existing result")
		}
	})
}

func TestSaveProbeIgnoresPreviousAddress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, _ := testApp(t)
		h := a.routes(nil)
		release := make(chan struct{})
		a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Host == "old.invalid" {
				<-release
				w.WriteHeader(503)
				return
			}
			w.WriteHeader(204)
		})
		created := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("web", "https://old.invalid"), 201))
		synctest.Wait()
		request(t, h, "PUT", "/api/services/"+created.ID, sample("web", "https://new.invalid"), 200)
		synctest.Wait()
		current, _ := a.store.get(created.ID)
		close(release)
		a.tasks.Wait()
		latest, _ := a.store.get(created.ID)
		if current.Probe == nil || current.Probe.Status != "online" || latest.Probe != current.Probe ||
			len(latest.ProbeHistory) != 1 || len(a.notifyStates) != 0 {
			t.Fatal("a slow probe blocked or overwrote the new address")
		}
	})
}

func TestSlowBatchCannotOverwriteSingleProbe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, _ := testApp(t)
		seedUnprobedServices(t, a,
			Service{ID: "fast", URL: "https://fast.invalid", ProbeType: "http"},
			Service{ID: "slow", URL: "https://slow.invalid", ProbeType: "http"},
		)
		release := make(chan struct{})
		var calls atomic.Int32
		a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Host == "slow.invalid" {
				<-release
			} else if calls.Add(1) == 1 {
				w.WriteHeader(503)
			}
		})
		go a.probeAll(t.Context())
		synctest.Wait()
		time.Sleep(time.Millisecond)
		fresh, _ := a.probeOne(t.Context(), "fast")
		close(release)
		synctest.Wait()
		latest, _ := a.store.get("fast")
		if fresh.Probe == nil || fresh.Probe.Status != "online" || latest.Probe != fresh.Probe || len(a.notifyStates) != 0 {
			t.Fatal("a late batch overwrote the newer single-service result or alert state")
		}
	})
}

func TestSaveServiceProbesOnlyNewOrChangedTargets(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	var calls int
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) { calls++; w.WriteHeader(204) })
	a.insecure = mockHTTP(func(w http.ResponseWriter, r *http.Request) { calls++; w.WriteHeader(503) })
	a.dialTCP = func(context.Context, string, string) (net.Conn, error) {
		calls++
		conn, peer := net.Pipe()
		peer.Close()
		return conn, nil
	}
	in := sample("web", "https://one.invalid")
	created := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	check := func(want int, status string) {
		t.Helper()
		a.tasks.Wait()
		rec, _ := a.store.get(created.ID)
		if calls != want {
			t.Fatalf("upstream calls = %d, want %d", calls, want)
		}
		if status == "" {
			if rec.Probe != nil || len(rec.ProbeHistory) != 0 {
				t.Fatal("disabled service retained probe data")
			}
		} else if rec.Probe == nil || rec.Probe.Status != status || len(rec.ProbeHistory) != 1 {
			t.Fatalf("%d upstream calls, probe %+v, history %v", calls, rec.Probe, rec.ProbeHistory)
		}
	}
	check(1, "online")
	edit := func() { request(t, h, "PUT", "/api/services/"+created.ID, in, 200) }
	in.Name = "renamed"
	edit()
	check(1, "online")
	in.URL = "https://two.invalid"
	edit()
	check(2, "online")
	in.Insecure = true
	edit()
	check(3, "offline")
	in.ProbeType = "tcp"
	edit()
	check(4, "online")
	in.ProbeType = "none"
	edit()
	check(4, "")
}
