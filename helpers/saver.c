// Saves, lists and deletes payloads on the console. Runs once per command; elfldr launches saved files by file:/ URI.
//
//   save <id> <version> <sha256> <url>
//   list
//   delete <id>
//
// Files are stored as <id>@<version>.elf, so the name alone identifies a payload.

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include "sha256.h"

#ifndef DATA_ROOT
#define DATA_ROOT "/data"
#endif

#define PORTAL_DIR DATA_ROOT "/payload-portal"
#define PAYLOAD_DIR PORTAL_DIR "/payloads"
#define LOCK_PATH PORTAL_DIR "/lock"
#define PART_PATH PORTAL_DIR "/download.part"

#define MAX_PAYLOAD_BYTES (256u * 1024 * 1024)
#define CHUNK_BYTES (256 * 1024)

int sceNetInit(void);
int sceNetPoolCreate(const char *name, int size, int flags);
int sceNetPoolDestroy(int pool);
int sceSslInit(size_t pool_size);
int sceSslTerm(int ssl);
int sceHttpInit(int net_pool, int ssl, size_t pool_size);
int sceHttpTerm(int http);
int sceHttpCreateTemplate(int http, const char *agent, int version, int auto_proxy);
int sceHttpDeleteTemplate(int tmpl);
int sceHttpsSetSslCallback(int id, void *callback, void *arg);
int sceHttpSetConnectTimeOut(int id, uint32_t usec);
int sceHttpSetRecvTimeOut(int id, uint32_t usec);
int sceHttpCreateConnectionWithURL(int tmpl, const char *url, int keep_alive);
int sceHttpDeleteConnection(int conn);
int sceHttpCreateRequestWithURL(int conn, int method, const char *url, uint64_t length);
int sceHttpDeleteRequest(int request);
int sceHttpSendRequest(int request, const void *data, size_t size);
int sceHttpGetStatusCode(int request, int *status);
int sceHttpGetResponseContentLength(int request, int *result, uint64_t *length);
int sceHttpReadData(int request, void *data, size_t size);

static uint8_t chunk[CHUNK_BYTES];

static int fail(const char *what, int code) {
  printf("[saver] ERROR: %s (0x%08X)\n", what, code);
  return -1;
}

static int fail_errno(const char *what, const char *path) {
  printf("[saver] ERROR: %s %s: %s\n", what, path, strerror(errno));
  return -1;
}

// Names become file names, so this also rules out path traversal.
static int valid_name(const char *name, size_t max) {
  static const char allowed[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-";
  size_t length = strlen(name);
  return length > 0 && length <= max && name[0] != '.' && strspn(name, allowed) == length;
}

static int valid_sha256(const char *hex) {
  return strlen(hex) == 64 && strspn(hex, "0123456789abcdef") == 64;
}

// Integrity comes from the SHA-256 check, and the console may not trust the site's certificate authority.
static int accept_certificate(void) {
  return 0;
}

static int copy_response(int request, FILE *out, char hex[65]) {
  int status = 0;
  int length_missing = 0;
  uint64_t length = 0;
  uint64_t received = 0;
  int next_percent = 25;
  sha256_t hash;
  int err;

  if ((err = sceHttpSendRequest(request, NULL, 0)) < 0) {
    return fail("request failed", err);
  }
  if ((err = sceHttpGetStatusCode(request, &status)) < 0 || status != 200) {
    return fail("server did not return the payload, HTTP status", err < 0 ? err : status);
  }
  if ((err = sceHttpGetResponseContentLength(request, &length_missing, &length)) < 0) {
    return fail("no content length", err);
  }
  if (length_missing || !length || length > MAX_PAYLOAD_BYTES) {
    return fail("missing or unreasonable payload size", (int)length);
  }

  sha256_init(&hash);
  for (;;) {
    int got = sceHttpReadData(request, chunk, sizeof(chunk));
    if (got < 0) {
      return fail("download interrupted", got);
    }
    if (got == 0) {
      break;
    }
    received += got;
    if (received > length) {
      return fail("download larger than announced", (int)received);
    }
    if (fwrite(chunk, 1, got, out) != (size_t)got) {
      return fail_errno("write", PART_PATH);
    }
    sha256_update(&hash, chunk, got);
    while (next_percent <= 100 && received * 100 / length >= (uint64_t)next_percent) {
      printf("[saver] downloaded %d%%\n", next_percent);
      next_percent += 25;
    }
  }
  if (received != length) {
    return fail("download cut short, bytes received", (int)received);
  }
  sha256_final_hex(&hash, hex);
  return 0;
}

static int download(const char *url, FILE *out, char hex[65]) {
  int result = -1;
  int pool = -1, ssl = -1, http = -1, tmpl = -1, conn = -1, request = -1;

  sceNetInit();
  if ((pool = sceNetPoolCreate("payload_portal", 64 * 1024, 0)) < 0) {
    fail("sceNetPoolCreate", pool);
  } else if ((ssl = sceSslInit(256 * 1024)) < 0) {
    fail("sceSslInit", ssl);
  } else if ((http = sceHttpInit(pool, ssl, 128 * 1024)) < 0) {
    fail("sceHttpInit", http);
  } else if ((tmpl = sceHttpCreateTemplate(http, "payload-portal", 2, 1)) < 0) {
    fail("sceHttpCreateTemplate", tmpl);
  } else {
    sceHttpsSetSslCallback(tmpl, accept_certificate, NULL);
    sceHttpSetConnectTimeOut(tmpl, 15 * 1000 * 1000);
    sceHttpSetRecvTimeOut(tmpl, 30 * 1000 * 1000);
    if ((conn = sceHttpCreateConnectionWithURL(tmpl, url, 0)) < 0) {
      fail("sceHttpCreateConnectionWithURL", conn);
    } else if ((request = sceHttpCreateRequestWithURL(conn, 0, url, 0)) < 0) {
      fail("sceHttpCreateRequestWithURL", request);
    } else {
      result = copy_response(request, out, hex);
    }
  }

  if (request >= 0) sceHttpDeleteRequest(request);
  if (conn >= 0) sceHttpDeleteConnection(conn);
  if (tmpl >= 0) sceHttpDeleteTemplate(tmpl);
  if (http >= 0) sceHttpTerm(http);
  if (ssl >= 0) sceSslTerm(ssl);
  if (pool >= 0) sceNetPoolDestroy(pool);
  return result;
}

static int hash_file(const char *path, char hex[65], uint64_t *size) {
  sha256_t hash;
  size_t got;
  FILE *f = fopen(path, "rb");
  if (!f) {
    return fail_errno("open", path);
  }
  sha256_init(&hash);
  while ((got = fread(chunk, 1, sizeof(chunk), f)) > 0) {
    sha256_update(&hash, chunk, got);
  }
  int failed = ferror(f);
  fclose(f);
  if (failed) {
    return fail_errno("read", path);
  }
  *size = hash.length;
  sha256_final_hex(&hash, hex);
  return 0;
}

// Returns the version part of "<id>@<version>.elf", cut in place, or NULL for other files.
static char *split_file_name(char *name) {
  size_t length = strlen(name);
  char *at = strchr(name, '@');
  if (!at || length < 5 || strcmp(name + length - 4, ".elf")) {
    return NULL;
  }
  name[length - 4] = 0;
  *at = 0;
  return at + 1;
}

// Removes every stored version of a payload except keep_version. Returns the number removed, or -1.
static int remove_versions(const char *id, const char *keep_version) {
  char path[1024];
  char name[256];
  struct dirent *entry;
  int removed = 0;
  DIR *dir = opendir(PAYLOAD_DIR);
  if (!dir) {
    return fail_errno("open", PAYLOAD_DIR);
  }
  while ((entry = readdir(dir))) {
    snprintf(name, sizeof(name), "%s", entry->d_name);
    char *version = split_file_name(name);
    if (!version || strcmp(name, id) || (keep_version && !strcmp(version, keep_version))) {
      continue;
    }
    snprintf(path, sizeof(path), PAYLOAD_DIR "/%s", entry->d_name);
    if (unlink(path)) {
      closedir(dir);
      return fail_errno("delete", path);
    }
    removed++;
  }
  closedir(dir);
  return removed;
}

static int save(const char *id, const char *version, const char *sha256, const char *url) {
  char path[1024];
  char actual[65];

  if (!valid_name(id, 64) || !valid_name(version, 32) || !valid_sha256(sha256)) {
    return fail("invalid id, version or sha256", 0);
  }

  FILE *out = fopen(PART_PATH, "wb");
  if (!out) {
    return fail_errno("open", PART_PATH);
  }
  int failed = download(url, out, actual);
  if (!failed && (fflush(out) || fsync(fileno(out)))) {
    failed = fail_errno("write", PART_PATH);
  }
  if (fclose(out) && !failed) {
    failed = fail_errno("close", PART_PATH);
  }
  if (!failed && strcmp(actual, sha256)) {
    printf("[saver] ERROR: hash mismatch, got %s\n", actual);
    failed = -1;
  }

  snprintf(path, sizeof(path), PAYLOAD_DIR "/%s@%s.elf", id, version);
  if (!failed && rename(PART_PATH, path)) {
    failed = fail_errno("move into place", path);
  }
  if (failed) {
    unlink(PART_PATH);
    return -1;
  }
  if (remove_versions(id, version) < 0) {
    return -1;
  }
  printf("[saver] OK: saved %s %s\n", id, version);
  return 0;
}

static int list(void) {
  char path[1024];
  char name[256];
  char hex[65];
  uint64_t size;
  struct dirent *entry;
  DIR *dir = opendir(PAYLOAD_DIR);
  if (!dir) {
    return fail_errno("open", PAYLOAD_DIR);
  }
  while ((entry = readdir(dir))) {
    snprintf(name, sizeof(name), "%s", entry->d_name);
    char *version = split_file_name(name);
    if (!version) {
      continue;
    }
    snprintf(path, sizeof(path), PAYLOAD_DIR "/%s", entry->d_name);
    if (hash_file(path, hex, &size)) {
      closedir(dir);
      return -1;
    }
    printf("[saver] item %s %s %s %llu\n", name, version, hex, (unsigned long long)size);
  }
  closedir(dir);
  printf("[saver] OK: listed\n");
  return 0;
}

static int delete(const char *id) {
  if (!valid_name(id, 64)) {
    return fail("invalid id", 0);
  }
  int removed = remove_versions(id, NULL);
  if (removed < 0) {
    return -1;
  }
  if (!removed) {
    return fail("not saved", 0);
  }
  printf("[saver] OK: deleted %s\n", id);
  return 0;
}

int main(int argc, char **argv) {
  const char *command = argc > 1 ? argv[1] : "";

  setvbuf(stdout, NULL, _IONBF, 0);

  if ((mkdir(PORTAL_DIR, 0755) && errno != EEXIST) || (mkdir(PAYLOAD_DIR, 0755) && errno != EEXIST)) {
    fail_errno("create", PAYLOAD_DIR);
    return 1;
  }
  int lock = open(LOCK_PATH, O_CREAT | O_RDWR, 0644);
  if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB)) {
    fail_errno("another command is running, or lock failed:", LOCK_PATH);
    return 1;
  }

  int result;
  if (argc == 6 && !strcmp(command, "save")) {
    result = save(argv[2], argv[3], argv[4], argv[5]);
  } else if (argc == 2 && !strcmp(command, "list")) {
    result = list();
  } else if (argc == 3 && !strcmp(command, "delete")) {
    result = delete(argv[2]);
  } else {
    result = fail("expected save, list or delete", argc);
  }
  return result ? 1 : 0;
}
