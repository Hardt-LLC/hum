package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const list = "SELECT id,body FROM notes ORDER BY id LIMIT 16"
const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notes</title><link rel="icon" href="data:,"></head><body><div id="hum-root"><ul>`
const tail = `</ul></div></body></html>`

var escape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;", "\t", "&#9;", "\r", "&#13;", "\n", "&#10;")

type note struct {
	ID   int32  `json:"id"`
	Body string `json:"body"`
}

type reply struct {
	status int
	mime   string
	data   []byte
}

func pool(size int32) *pgxpool.Pool {
	cfg, err := pgxpool.ParseConfig(os.Getenv("HUM_DATABASE"))
	if err != nil {
		log.Fatal(err)
	}
	cfg.MaxConns = size
	p, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		log.Fatal(err)
	}
	return p
}

func serve(c *gin.Context, tx pgx.Tx) (reply, error) {
	ctx := c.Request.Context()
	method := c.Request.Method
	key := c.Param("id")
	var id int64
	if key != "" {
		var err error
		id, err = strconv.ParseInt(key, 10, 32)
		if err != nil || key[0] < '1' || key[0] > '9' {
			return reply{status: 400}, nil
		}
	}
	if method == http.MethodGet {
		sql := list
		var args []any
		if key != "" {
			sql = "SELECT id,body FROM notes WHERE id = $1"
			args = []any{int32(id)}
		}
		rows, err := tx.Query(ctx, sql, args...)
		if err != nil {
			return reply{}, err
		}
		notes, err := pgx.CollectRows(rows, pgx.RowToStructByPos[note])
		if err != nil {
			return reply{}, err
		}
		if c.FullPath() == "/board" {
			var page strings.Builder
			page.WriteString(head)
			for _, n := range notes {
				fmt.Fprintf(&page, "<li>%d: %s</li>", n.ID, escape.Replace(n.Body))
			}
			page.WriteString(tail)
			return reply{200, "text/html; charset=utf-8", []byte(page.String())}, nil
		}
		var data bytes.Buffer
		encoder := json.NewEncoder(&data)
		encoder.SetEscapeHTML(false) // JSON is a standalone response, not inline HTML.
		if err := encoder.Encode(notes); err != nil {
			return reply{}, err
		}
		return reply{200, "application/json; charset=utf-8", bytes.TrimSuffix(data.Bytes(), []byte{'\n'})}, nil
	}
	create := method == http.MethodPost
	sql := "DELETE FROM notes WHERE id = $1"
	args := []any{int32(id)}
	if method != http.MethodDelete {
		var draft map[string]string
		if c.ContentType() != "application/json" {
			return reply{status: 415}, nil
		}
		if err := c.ShouldBindJSON(&draft); err != nil || len(draft) != 1 {
			return reply{status: 422}, nil
		}
		body := strings.TrimSpace(draft["body"])
		if body == "" || strings.ContainsRune(body, 0) || utf8.RuneCountInString(body) > 160 {
			return reply{status: 422}, nil
		}
		if create {
			sql = "INSERT INTO notes(id,body) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING"
		} else {
			sql = "UPDATE notes SET body = $2 WHERE id = $1"
		}
		args = append(args, body)
	}
	tag, err := tx.Exec(ctx, sql, args...)
	if err != nil {
		return reply{}, err
	}
	if tag.RowsAffected() != 1 {
		if create {
			return reply{status: 409}, nil
		}
		return reply{status: 404}, nil
	}
	if create {
		return reply{status: 201}, nil
	}
	return reply{status: 204}, nil
}

func main() {
	readers, writer := pool(2), pool(1)
	defer readers.Close()
	defer writer.Close()
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	handle := func(c *gin.Context) {
		p, opts := writer, pgx.TxOptions{IsoLevel: pgx.Serializable}
		if c.Request.Method == http.MethodGet {
			p, opts = readers, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
		}
		ctx := c.Request.Context()
		tx, err := p.BeginTx(ctx, opts)
		if err != nil {
			log.Print(err)
			c.Status(500)
			return
		}
		defer tx.Rollback(ctx)
		resp, err := serve(c, tx)
		if err == nil && resp.status < 400 {
			err = tx.Commit(ctx)
		}
		if err != nil {
			log.Print(err)
			c.Status(500)
			return
		}
		if resp.data == nil {
			c.Status(resp.status)
		} else {
			c.Data(resp.status, resp.mime, resp.data)
		}
	}
	r.GET("/notes", handle)
	r.GET("/notes/:id", handle)
	r.GET("/board", handle)
	r.POST("/notes/:id", handle)
	r.PATCH("/notes/:id", handle)
	r.DELETE("/notes/:id", handle)
	log.Fatal(r.Run("127.0.0.1:4317"))
}
