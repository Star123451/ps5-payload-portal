// Downloads, hashing and the saved payloads folder. Shared by saver.c and portal.c.
#pragma once

#include <stdint.h>
#include <stdio.h>
#include <time.h>

#ifndef DATA_ROOT
#define DATA_ROOT "/data"
#endif

#define PORTAL_DIR DATA_ROOT "/payload-portal"
#define PAYLOAD_DIR PORTAL_DIR "/payloads"

// Where messages go, or NULL for nowhere. Only one operation runs at a time, so one stream is enough.
extern FILE *say;

void report(const char *format, ...) __attribute__((format(printf, 1, 2)));
int fail(const char *what, int code);
int fail_errno(const char *what, const char *path);

int valid_name(const char *name, size_t max);
int valid_sha256(const char *hex);
int make_dir(const char *path);
int hash_file(const char *path, char hex[65], uint64_t *size);

// When set, downloads fail once this many seconds of the monotonic clock have passed, so a server that sends a byte at a time
// can't hold up everything else. 0 means no limit.
extern time_t download_deadline;
time_t monotonic_seconds(void);

// Keeps saver.elf and portal.elf from writing at the same time. Returns a descriptor to close, or -1.
int lock_files(void);

// Downloads to a temporary file and moves it to path only if the hash matches. sha256 may be NULL when something else proves the content.
int fetch_file(const char *url, const char *path, const char *sha256, uint64_t max_bytes, int show_progress);

int save_payload(const char *id, const char *version, const char *sha256, const char *url);
int list_payloads(void);
int delete_payload(const char *id);
