#include "driver.h"
#include <stdint.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>
#if defined(__linux__)
#include <fcntl.h>
#include <linux/fs.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif

// No check-then-rename, no overwrite, and no interval where a crash leaves
// the official database with a forbidden second hard link.
int hum_publish(const char *from, const char *to) {
#if defined(__linux__)
    return syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE);
#elif defined(__APPLE__)
    return renamex_np(from, to, RENAME_EXCL);
#else
#error Unsupported SQLite companion platform
#endif
}

// Only the connection owner changes the deadline. EOF or child exit can set
// stopped concurrently, and starting a new request must never clear it.
struct hum_cancel { atomic_int stopped; sqlite3_int64 deadline; };
static sqlite3_int64 now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (sqlite3_int64)ts.tv_sec * 1000000000 + ts.tv_nsec;
}
hum_cancel *hum_cancel_new(void) {
    hum_cancel *c = malloc(sizeof *c);
    if (c) { atomic_init(&c->stopped, 0); c->deadline = 0; }
    return c;
}
void hum_cancel_stop(hum_cancel *c) { atomic_store(&c->stopped, 1); }
void hum_deadline(hum_cancel *c, sqlite3_int64 budget_ns) { c->deadline = now_ns() + budget_ns; }
static int stopped(void *ctx) {
    hum_cancel *c = ctx;
    return atomic_load(&c->stopped) || (c->deadline && now_ns() >= c->deadline);
}
// Lock waits do not execute VM instructions. Cap each wait at 250 ms and
// check the same cancellation state between short sleeps.
static int busy(void *ctx, int attempt) {
    if (attempt >= 25 || stopped(ctx)) return 0;
    sqlite3_sleep(10);
    return !stopped(ctx);
}

// SQLite's aggregate storage need not be aligned for a 128-bit value.
// With at most INT64_MAX rows the exact sum of int64 values always fits.
struct total { unsigned char bytes[sizeof(__int128)]; int seen, invalid; };
static void sum_step(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    int type = sqlite3_value_type(argv[0]);
    if (type == SQLITE_NULL) return;
    struct total *t = sqlite3_aggregate_context(ctx, sizeof *t);
    if (!t) { sqlite3_result_error_nomem(ctx); return; }
    if (type != SQLITE_INTEGER) { t->invalid = 1; return; }
    __int128 n;
    memcpy(&n, t->bytes, sizeof n);
    n += sqlite3_value_int64(argv[0]);
    memcpy(t->bytes, &n, sizeof n);
    t->seen = 1;
}
static void sum_result(sqlite3_context *ctx) {
    struct total *t = sqlite3_aggregate_context(ctx, 0);
    if (!t || !t->seen || t->invalid) return;
    __int128 n;
    memcpy(&n, t->bytes, sizeof n);
    if (n >= -9007199254740991LL && n <= 9007199254740991LL) sqlite3_result_int64(ctx, (sqlite3_int64)n);
}

int hum_configure(sqlite3 *db, hum_cancel *cancel) {
    sqlite3_progress_handler(db, 1000, stopped, cancel);
    if (sqlite3_busy_handler(db, busy, cancel) != SQLITE_OK) return SQLITE_ERROR;
    sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 8*1024*1024);
    if (sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL) != SQLITE_OK ||
        sqlite3_db_config(db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, NULL) != SQLITE_OK) return SQLITE_ERROR;
    return sqlite3_create_function_v2(db, "hum_sum", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, NULL, sum_step, sum_result, NULL);
}

static int eq(const char *a, const char *b) { return a && sqlite3_stricmp(a, b) == 0; }
static int authorize(void *context, int action, const char *a, const char *b, const char *db, const char *origin) {
    enum hum_policy policy = (enum hum_policy)(intptr_t)context;
    // Hum migrations never define triggers or views. Don't let stored SQL
    // execute on behalf of a caller, even in an externally modified database.
    int altering = policy == HUM_ALTER;
    int ddl = altering || policy == HUM_DDL;
    // RENAME checks references in the temp catalog even when temp is empty.
    if (origin || (db && !eq(db, "main") && !(altering && eq(db,"temp") && eq(a,"sqlite_temp_master")))) return SQLITE_DENY;
    const char *table = (action == SQLITE_ALTER_TABLE || action == SQLITE_CREATE_INDEX || action == SQLITE_DROP_INDEX) ? b : a;
    if (eq(table,"hum_migrations")) return SQLITE_DENY;
    int catalog = eq(a,"sqlite_master") || eq(a,"sqlite_schema");
    switch (action) {
    case SQLITE_SELECT: return SQLITE_OK;
    case SQLITE_FUNCTION:
        return eq(b,"load_extension") || eq(b,"readfile") || eq(b,"writefile") || eq(b,"fts3_tokenizer") ? SQLITE_DENY : SQLITE_OK;
    case SQLITE_READ:
        // Never expose page inspection modules even if a system SQLite build
        // (rather than the release amalgamation) happens to register them.
        if (eq(a,"sqlite_dbpage") || eq(a,"sqlite_dbdata") || eq(a,"sqlite_dbptr") || eq(a,"dbstat")) return SQLITE_DENY;
        if ((catalog && !ddl) || (a && sqlite3_strnicmp(a,"pragma_",7)==0 && !(altering && eq(a,"pragma_quick_check")))) return SQLITE_DENY;
        return SQLITE_OK;
    case SQLITE_INSERT: case SQLITE_UPDATE: case SQLITE_DELETE:
        return policy != HUM_READ && (!catalog || ddl) ? SQLITE_OK : SQLITE_DENY;
    case SQLITE_PRAGMA:
        // ADD COLUMN checks the updated table's constraints on recent SQLite.
        return altering && eq(a,"quick_check") && b && !eq(b,"hum_migrations") ? SQLITE_OK : SQLITE_DENY;
    case SQLITE_CREATE_TABLE: case SQLITE_CREATE_INDEX: case SQLITE_DROP_TABLE: case SQLITE_DROP_INDEX: case SQLITE_REINDEX: case SQLITE_ALTER_TABLE:
        return ddl ? SQLITE_OK : SQLITE_DENY;
    default: return SQLITE_DENY;
    }
}
int hum_policy(sqlite3 *db, enum hum_policy policy) {
    return sqlite3_set_authorizer(db, policy == HUM_INTERNAL ? NULL : authorize, (void *)(intptr_t)policy);
}
int hum_exec(sqlite3 *db, hum_cancel *cancel, const char *sql) {
    if (stopped(cancel)) return SQLITE_INTERRUPT;
    int rc = sqlite3_exec(db, sql, NULL, NULL, NULL);
    return rc == SQLITE_CONSTRAINT ? sqlite3_extended_errcode(db) : rc;
}
int hum_prepare(sqlite3 *db, hum_cancel *cancel, const char *sql, int bytes, sqlite3_stmt **stmt) {
    if (stopped(cancel)) return SQLITE_INTERRUPT;
    const char *tail = NULL;
    int rc = sqlite3_prepare_v2(db, sql, bytes, stmt, &tail);
    if (rc == SQLITE_OK && (!*stmt || tail != sql + bytes)) {
        sqlite3_finalize(*stmt); *stmt = NULL;
        return SQLITE_ERROR;
    }
    return rc;
}
int hum_bind_text(sqlite3_stmt *stmt, int i, const char *s, int n) {
    return sqlite3_bind_text(stmt, i, s, n, SQLITE_TRANSIENT);
}
