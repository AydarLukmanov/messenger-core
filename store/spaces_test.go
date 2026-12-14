// Space membership must agree in the timeline, paged stream and search.
package store

import (
	"path/filepath"
	"reflect"
	"testing"
)

func TestSpaceFilters(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.DB().Close()
	ss := Spaces{Items: []Space{
		{"work", "Work", []string{"gm"}, []string{"tg:team"}, []string{"gm:news", "gm:other"}},
		{"later", "Later", []string{}, []string{"gm:other", "tg:team"}, []string{}},
	}}
	if err := ss.Validate(); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveSpaces(ss); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveSpaces(ss); err != ErrSpaceConflict {
		t.Fatal("stale write", err)
	}
	ss.Revision++
	if got, err := s.Spaces(); err != nil || !reflect.DeepEqual(got, ss) {
		t.Fatalf("%+v %v", got, err)
	}
	for i, id := range []string{"tg:team", "gm:new", "gm:other", "gm:news", "gm2:new"} {
		if _, err := s.AddMessage(Message{ChatID: id, ID: "1", TS: int64(i + 1), Text: "hello"}, AccountOf(id), true); err != nil {
			t.Fatal(err)
		}
	}
	for space, want := range map[string][]string{"work": {"gm:new", "tg:team"}, "later": {"gm:other", "tg:team"}, "unsorted": {"gm2:new", "gm:news"}, "missing": {}} {
		q := StreamQuery{Space: space, Limit: 1}
		for _, id := range want {
			page, err := s.Stream(q)
			if err != nil || len(page) != 1 || page[0].ChatID != id {
				t.Fatalf("%s page: %+v %v", space, page, err)
			}
			q.Before, q.BeforeSeq = page[0].TS, page[0].Seq
		}
		if page, err := s.Stream(q); err != nil || len(page) != 0 {
			t.Fatalf("%s end: %+v %v", space, page, err)
		}
		if ticks, err := s.Timeline(q, 0); err != nil || len(ticks) != len(want) {
			t.Fatalf("%s ticks: %+v %v", space, ticks, err)
		}
		hits, err := s.SearchAll(SearchQuery{Space: space, Q: "hello"})
		if err != nil || len(hits) != len(want) {
			t.Fatalf("%s hits: %+v %v", space, hits, err)
		}
		for i, id := range want {
			if hits[i].ChatID != id {
				t.Fatal("wrong search result", hits[i].ChatID)
			}
		}
	}
	if page, err := s.Stream(StreamQuery{Space: "work", Account: "tg", Dir: "in", Unread: true}); err != nil || len(page) != 1 || page[0].ChatID != "tg:team" {
		t.Fatal("combined filters", page, err)
	}
	if err := s.DeleteAccount("gm"); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Spaces(); err != nil || got.Revision != 2 || len(got.Items[0].Accounts)+len(got.Items[0].Except) != 0 || len(got.Items[1].Chats) != 1 {
		t.Fatal("account cleanup", got, err)
	}
	if err := s.SaveSpaces(Spaces{Revision: 2, Items: []Space{}}); err != nil {
		t.Fatal(err)
	}
	if hits, err := s.SearchAll(SearchQuery{Q: "hello"}); err != nil || len(hits) != 2 {
		t.Fatal("messages changed", hits, err)
	}
}
