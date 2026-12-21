package main

import (
	"testing"

	"github.com/jackc/pgx/v5/pgproto3"
)

func TestStartupKeepsFixedSessionSettings(t *testing.T) {
	params := map[string]string{
		"user": "bench", "database": "native", "application_name": "hum-native-writer",
		"options": "-c search_path=custom", "statement_timeout": "1111", "TimeZone": "Europe/London",
	}
	s := &pgproto3.StartupMessage{ProtocolVersion: 196608, Parameters: params}
	for _, lane := range []string{"hum-tcp", "hum", "gin", "axum"} {
		p, err := startup(lane, s)
		if err != nil || p["options"] == params["options"] || p["statement_timeout"] == "1111" || p["TimeZone"] != "" {
			t.Fatalf("%s forwarded external settings or rejected the fixture: %v %v", lane, p, err)
		}
		if lane == "hum-tcp" && p["application_name"] != "hum-native-writer" {
			t.Fatal("lost the native pool identity")
		}
	}
	params["application_name"] = "unspecified"
	if _, err := startup("hum-tcp", s); err == nil {
		t.Fatal("accepted unrecognized native pool")
	}
	params["database"] = "other"
	if _, err := startup("gin", s); err == nil {
		t.Fatal("unexpected database mapped silently onto the fixture")
	}
}
