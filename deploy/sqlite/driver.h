#ifndef HUM_SQLITE_DRIVER_H
#define HUM_SQLITE_DRIVER_H
#include <sqlite3.h>

typedef struct hum_cancel hum_cancel;
hum_cancel *hum_cancel_new(void);
void hum_cancel_stop(hum_cancel *);
void hum_deadline(hum_cancel *, sqlite3_int64 budget_ns);
int hum_configure(sqlite3 *, hum_cancel *);
int hum_exec(sqlite3 *, hum_cancel *, const char *);
int hum_prepare(sqlite3 *, hum_cancel *, const char *, int, sqlite3_stmt **);
int hum_bind_text(sqlite3_stmt *, int, const char *, int);
int hum_publish(const char *from, const char *to);

enum hum_policy { HUM_INTERNAL, HUM_READ, HUM_WRITE, HUM_DDL, HUM_ALTER };
int hum_policy(sqlite3 *, enum hum_policy);
#endif
