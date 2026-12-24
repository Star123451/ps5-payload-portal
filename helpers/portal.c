// Keeps a signed copy of the portal on the console and shows it on http://127.0.0.1:9040.
//
//   install    download and check everything, then stop
//   (nothing)  serve until the console restarts
//
// Nothing downloaded is trusted for where it came from: elfldr and the console's HTTP library don't check certificates here.
// The signed release names the hash of every file, and only files that match are shown, stored or run.

#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "files.h"
#include "release.h"
#include "release_key.h"

#ifndef SERVER
#define SERVER "https://portal.mart.fyi"
#endif
#ifndef PORT
#define PORT 9040
#endif
#define TEXT_OF(value) #value
#define HOST_WITH(port) "127.0.0.1:" TEXT_OF(port)
#define HOST HOST_WITH(PORT)

#define SITE_DIR PORTAL_DIR "/site"
#define RUN_DIR PORTAL_DIR "/run"
#define RELEASE_PATH PORTAL_DIR "/release"
#define NEW_RELEASE_PATH PORTAL_DIR "/release.new"
#define BLOCKED_PATH PORTAL_DIR "/blocked"
#define NEW_BLOCKED_PATH PORTAL_DIR "/blocked.new"
// Hashes of files that matched a signed release once, so saved copies stay usable after their version leaves the list.
#define VERIFIED_PATH PORTAL_DIR "/verified"

#define MAX_RELEASE_BYTES (1024 * 1024)
#define MAX_FILE_BYTES (32u * 1024 * 1024)
#define MAX_PAYLOAD_BYTES (256u * 1024 * 1024)
#define MAX_BLOCKED 2048
#define MAX_LIST_BYTES (256 * 1024)
#define REFRESH_LIMIT_SECONDS 90
#define INSTALL_LIMIT_SECONDS (10 * 60)
#define REFRESH_SECONDS (10 * 60)
// A slow or missing connection must not keep the portal from opening with the copy it has.
#define OPEN_WAIT_SECONDS 4
#define FIRST_WAIT_SECONDS 90

// Held for a whole operation or refresh, because files.c has one report stream and one temporary file.
static pthread_mutex_t work_lock = PTHREAD_MUTEX_INITIALIZER;

// Guards everything below. Never held while downloading.
static pthread_mutex_t state_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t refreshed = PTHREAD_COND_INITIALIZER;
static struct release current;
// A page that opened just before an update still asks for the files it was built with.
static struct release previous;
// Blocks learned from the server since the current release. The release's own blocked lines come on top and can't be taken away.
static char blocked[MAX_BLOCKED][65];
static size_t blocked_count;
static int refreshing;
static time_t next_refresh;

static char *read_text(const char *path, size_t max, size_t *size) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  char *text = malloc(max + 1);
  *size = text ? fread(text, 1, max + 1, f) : 0;
  int bad = !text || ferror(f) || *size > max;
  fclose(f);
  if (bad) {
    free(text);
    return NULL;
  }
  text[*size] = 0;
  return text;
}

static int read_release(const char *path, struct release *release) {
  size_t size;
  char *text = read_text(path, MAX_RELEASE_BYTES, &size);
  int failed = !text || parse_release(text, size, RELEASE_KEY, release);
  free(text);
  return failed ? -1 : 0;
}

static void site_path(char *path, size_t size, const struct entry *entry) {
  snprintf(path, size, SITE_DIR "/%s", entry->sha256);
}

static int has_content(const char *path, const struct entry *entry) {
  char hex[65];
  uint64_t size;
  if (access(path, R_OK) || hash_file(path, hex, &size)) return 0;
  return size == entry->size && !strcmp(hex, entry->sha256);
}

// Reads the site into memory, checking each file again. What is served can't change on disk afterwards.
static int load_site(struct release *release) {
  int has_index = 0;
  for (size_t i = 0; i < release->count; i++) {
    struct entry *entry = &release->entries[i];
    char path[1024];
    size_t size;
    if (entry->kind != SITE) continue;
    site_path(path, sizeof(path), entry);
    if (entry->size > MAX_FILE_BYTES || !has_content(path, entry)) return fail("site file missing or changed", 0);
    entry->data = (uint8_t *)read_text(path, entry->size, &size);
    if (!entry->data || size != entry->size) return fail_errno("read", path);
    has_index |= !strcmp(entry->name, "index.html");
  }
  return has_index ? 0 : fail("release has no index.html", 0);
}

static void activate(struct release *release) {
  pthread_mutex_lock(&state_lock);
  free_release(&previous);
  previous = current;
  current = *release;
  pthread_mutex_unlock(&state_lock);
}

// Even when its files are damaged, the stored release still says which releases are too old to accept.
static void load_stored_release(void) {
  struct release stored;
  if (read_release(RELEASE_PATH, &stored)) return;
  long long seq = stored.seq;
  if (load_site(&stored)) free_release(&stored);
  else activate(&stored);
  current.seq = seq;
}

static int is_listed(const struct release *release, const char *sha256) {
  for (size_t i = 0; i < release->count; i++) {
    if (release->entries[i].kind == SITE && !strcmp(release->entries[i].sha256, sha256)) return 1;
  }
  return 0;
}

static void remove_old_site_files(void) {
  char path[1024];
  struct dirent *entry;
  DIR *dir = opendir(SITE_DIR);
  if (!dir) return;
  while ((entry = readdir(dir))) {
    if (!valid_sha256(entry->d_name) || is_listed(&current, entry->d_name) || is_listed(&previous, entry->d_name)) continue;
    snprintf(path, sizeof(path), SITE_DIR "/%s", entry->d_name);
    unlink(path);
  }
  closedir(dir);
}

static int fetch_entry(const struct entry *entry, const char *path) {
  char url[256];
  if (has_content(path, entry)) return 0;
  snprintf(url, sizeof(url), SERVER "/c/%s", entry->sha256);
  report("[portal] step: download %s\n", entry->name);
  return entry->size > MAX_FILE_BYTES ? fail("file too large", (int)entry->size) : fetch_file(url, path, entry->sha256, MAX_FILE_BYTES, 0);
}

// The caller holds state_lock.
static int is_blocked(const char *sha256) {
  for (size_t i = 0; i < blocked_count; i++) {
    if (!strcmp(blocked[i], sha256)) return 1;
  }
  for (size_t i = 0; i < current.count; i++) {
    if (current.entries[i].kind == BLOCKED && !strcmp(current.entries[i].sha256, sha256)) return 1;
  }
  return 0;
}

// Adds the blocks in a file to those already known.
static void add_blocked(const char *path) {
  size_t size;
  char *text = read_text(path, MAX_LIST_BYTES, &size);
  if (!text) return;
  pthread_mutex_lock(&state_lock);
  char *rest = text;
  for (char *line; (line = strsep(&rest, "\n")) && blocked_count < MAX_BLOCKED;) {
    if (valid_sha256(line) && !is_blocked(line)) memcpy(blocked[blocked_count++], line, 65);
  }
  pthread_mutex_unlock(&state_lock);
  free(text);
}

// This answer isn't signed, so it may only add blocks. A newer signed release starts the list over, because it was signed with
// the blocks that were in force by then. The caller holds work_lock.
static void refresh_blocked(int start_over) {
  FILE *before = say;
  say = NULL;
  if (!fetch_file(SERVER "/blocked", NEW_BLOCKED_PATH, NULL, MAX_LIST_BYTES, 0)) {
    pthread_mutex_lock(&state_lock);
    if (start_over) blocked_count = 0;
    pthread_mutex_unlock(&state_lock);
    add_blocked(NEW_BLOCKED_PATH);
    // Only this thread changes the list, so it can be read without the lock here.
    FILE *f = fopen(NEW_BLOCKED_PATH, "wb");
    int failed = !f;
    for (size_t i = 0; f && i < blocked_count; i++) failed |= fprintf(f, "%s\n", blocked[i]) < 0;
    if (f) failed |= fclose(f) != 0;
    if (failed || rename(NEW_BLOCKED_PATH, BLOCKED_PATH)) unlink(NEW_BLOCKED_PATH);
  }
  say = before;
}

// Brings the console's copy up to date. Every file is in place before the release that names it. The caller holds work_lock.
static int refresh_release(int *is_new) {
  struct release next, stored;
  char path[1024];

  report("[portal] step: check for a new release\n");
  if (fetch_file(SERVER "/release", NEW_RELEASE_PATH, NULL, MAX_RELEASE_BYTES, 0)) return -1;
  if (read_release(NEW_RELEASE_PATH, &next)) {
    unlink(NEW_RELEASE_PATH);
    return fail("the release isn't signed by Payload Portal, nothing was changed", 0);
  }
  // Another copy of this program may have stored a newer one since we read it.
  long long newest = current.seq;
  if (!read_release(RELEASE_PATH, &stored)) {
    if (stored.seq > newest) newest = stored.seq;
    free_release(&stored);
  }
  if (next.seq < newest) {
    free_release(&next);
    unlink(NEW_RELEASE_PATH);
    return fail("the release is older than the one on this console, nothing was changed", 0);
  }

  int failed = 0;
  for (size_t i = 0; !failed && i < next.count; i++) {
    const struct entry *entry = &next.entries[i];
    if (entry->kind == SITE) {
      site_path(path, sizeof(path), entry);
      failed = fetch_entry(entry, path);
    } else if (entry->kind == HELPER) {
      snprintf(path, sizeof(path), PORTAL_DIR "/%s", entry->name);
      failed = fetch_entry(entry, path);
    }
  }
  if (!failed) failed = load_site(&next);
  if (!failed && rename(NEW_RELEASE_PATH, RELEASE_PATH)) failed = fail_errno("move into place", RELEASE_PATH);
  if (failed) {
    free_release(&next);
    return -1;
  }
  report("[portal] step: release %lld is ready\n", next.seq);
  if (next.seq == current.seq && current.entries) {
    free_release(&next);
  } else {
    *is_new = next.seq > current.seq;
    activate(&next);
    remove_old_site_files();
  }
  return 0;
}

static int refresh(int limit_seconds) {
  int is_new = 0;
  download_deadline = monotonic_seconds() + limit_seconds;
  int failed = refresh_release(&is_new);
  // A release that can't be read must not hold up a block.
  download_deadline = monotonic_seconds() + 20;
  refresh_blocked(is_new);
  download_deadline = 0;
  return failed;
}

static void *refresh_thread(void *unused) {
  (void)unused;
  pthread_mutex_lock(&work_lock);
  say = NULL;
  int lock = lock_files();
  int failed = lock < 0 || refresh(REFRESH_LIMIT_SECONDS);
  if (lock >= 0) close(lock);
  pthread_mutex_unlock(&work_lock);

  pthread_mutex_lock(&state_lock);
  refreshing = 0;
  // After a failure the next visit tries again.
  if (!failed) next_refresh = monotonic_seconds() + REFRESH_SECONDS;
  pthread_cond_broadcast(&refreshed);
  pthread_mutex_unlock(&state_lock);
  return NULL;
}

static int start_thread(void *(*run)(void *), void *argument) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, run, argument)) return -1;
  pthread_detach(thread);
  return 0;
}

// Called when someone opens the portal: starts a refresh if one is due, and gives it a moment to finish.
static void wait_for_refresh(void) {
  pthread_mutex_lock(&state_lock);
  if (!refreshing && monotonic_seconds() >= next_refresh) {
    refreshing = !start_thread(refresh_thread, NULL);
  }
  struct timespec until;
  clock_gettime(CLOCK_REALTIME, &until);
  until.tv_sec += current.entries ? OPEN_WAIT_SECONDS : FIRST_WAIT_SECONDS;
  while (refreshing && pthread_cond_timedwait(&refreshed, &state_lock, &until) != ETIMEDOUT) {
  }
  pthread_mutex_unlock(&state_lock);
}

static void send_all(int fd, const void *data, size_t size) {
  const char *at = data;
  while (size) {
    ssize_t sent = write(fd, at, size);
    if (sent <= 0) return;
    at += sent;
    size -= (size_t)sent;
  }
}

static void answer(int fd, const char *status, const char *type, const void *body, size_t size) {
  char head[512];
  int length = snprintf(head, sizeof(head),
                        "HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %zu\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
                        "X-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
                        status, type, size);
  send_all(fd, head, (size_t)length);
  send_all(fd, body, size);
}

static void answer_text(int fd, const char *status, const char *text) {
  answer(fd, status, "text/plain; charset=utf-8", text, strlen(text));
}

static const char *type_of(const char *name) {
  static const char *const types[][2] = {
      {".html", "text/html; charset=utf-8"}, {".js", "text/javascript; charset=utf-8"}, {".css", "text/css; charset=utf-8"},
      {".json", "application/json"},         {".svg", "image/svg+xml"},                 {".png", "image/png"},
      {".woff2", "font/woff2"},
  };
  const char *dot = strrchr(name, '.');
  for (size_t i = 0; dot && i < sizeof(types) / sizeof(types[0]); i++) {
    if (!strcmp(dot, types[i][0])) return types[i][1];
  }
  return "application/octet-stream";
}

static void serve_site(int fd, const char *name) {
  uint8_t *copy = NULL;
  size_t size = 0;
  pthread_mutex_lock(&state_lock);
  const struct release *releases[] = {&current, &previous};
  for (int r = 0; !copy && r < 2; r++) {
    for (size_t i = 0; !copy && i < releases[r]->count; i++) {
      const struct entry *entry = &releases[r]->entries[i];
      if (entry->kind != SITE || strcmp(entry->name, name)) continue;
      size = entry->size;
      if ((copy = malloc(size))) memcpy(copy, entry->data, size);
    }
  }
  pthread_mutex_unlock(&state_lock);
  if (copy) answer(fd, "200 OK", type_of(name), copy, size);
  else if (!strcmp(name, "index.html")) answer_text(fd, "503 Service Unavailable", "Payload Portal couldn't load its signed copy. Check the console's internet connection, then open it again.\n");
  else answer_text(fd, "404 Not Found", "not found\n");
  free(copy);
}

static void serve_blocked(int fd) {
  pthread_mutex_lock(&state_lock);
  char *body = malloc((blocked_count + current.count) * 68 + 3);
  size_t length = 0;
  if (body) {
    body[length++] = '[';
    for (size_t i = 0; i < blocked_count + current.count; i++) {
      const struct entry *entry = i < blocked_count ? NULL : &current.entries[i - blocked_count];
      if (entry && entry->kind != BLOCKED) continue;
      length += (size_t)sprintf(body + length, "%s\"%s\"", length > 1 ? "," : "", entry ? entry->sha256 : blocked[i]);
    }
  }
  pthread_mutex_unlock(&state_lock);
  if (!body) return;
  body[length++] = ']';
  answer(fd, "200 OK", "application/json", body, length);
  free(body);
}

// Looks a payload up in the signed release. Returns 1 when found, 0 when it isn't listed, and -1 when it is blocked.
static int find_payload(const char *id, const char *version, struct entry *found) {
  int result = 0;
  pthread_mutex_lock(&state_lock);
  for (size_t i = 0; !result && i < current.count; i++) {
    const struct entry *entry = &current.entries[i];
    if (entry->kind != PAYLOAD || strcmp(entry->name, id) || strcmp(entry->version, version)) continue;
    *found = *entry;
    result = is_blocked(entry->sha256) ? -1 : 1;
  }
  pthread_mutex_unlock(&state_lock);
  return result;
}

static int is_blocked_now(const char *sha256) {
  pthread_mutex_lock(&state_lock);
  int result = is_blocked(sha256);
  pthread_mutex_unlock(&state_lock);
  return result;
}

static int was_verified(const char *sha256) {
  size_t size;
  char *text = read_text(VERIFIED_PATH, MAX_LIST_BYTES, &size);
  // Hashes all have the same length, so a match can only be a whole line.
  int found = text && strstr(text, sha256);
  free(text);
  return found;
}

static void remember_verified(const char *sha256) {
  if (was_verified(sha256)) return;
  FILE *f = fopen(VERIFIED_PATH, "ab");
  if (!f) return;
  fprintf(f, "%s\n", sha256);
  fclose(f);
}

static void empty_run_dir(const char *keep) {
  char path[1024];
  struct dirent *entry;
  DIR *dir = opendir(RUN_DIR);
  if (!dir) return;
  while ((entry = readdir(dir))) {
    if (entry->d_name[0] == '.' || !strcmp(entry->d_name, keep)) continue;
    snprintf(path, sizeof(path), RUN_DIR "/%s", entry->d_name);
    unlink(path);
  }
  closedir(dir);
}

// Puts a checked copy on disk for elfldr, which would otherwise download the payload itself and not check it.
static int ready(const char *id, const char *version) {
  struct entry payload;
  char name[128];
  char path[1024];
  int found = find_payload(id, version, &payload);
  if (found <= 0) return fail(found ? "this version was blocked" : "this version isn't in the signed list", 0);

  snprintf(path, sizeof(path), PAYLOAD_DIR "/%s@%s.elf", id, version);
  if (!has_content(path, &payload)) {
    snprintf(name, sizeof(name), "%s-%.16s.elf", id, payload.sha256);
    snprintf(path, sizeof(path), RUN_DIR "/%s", name);
    empty_run_dir(name);
    if (!has_content(path, &payload) && fetch_file(payload.url, path, payload.sha256, MAX_PAYLOAD_BYTES, 1)) return -1;
  }
  report("[saver] OK: ready file:%s\n", path);
  return 0;
}

// Copies saved before portal.elf was installed were never checked against anything signed, so being on the disk proves nothing.
static int check_saved(const char *id, const char *version) {
  struct entry payload;
  char path[1024];
  char hex[65];
  uint64_t size;
  if (!valid_name(id, 64) || !valid_name(version, 32)) return fail("invalid id or version", 0);
  snprintf(path, sizeof(path), PAYLOAD_DIR "/%s@%s.elf", id, version);
  if (hash_file(path, hex, &size)) return -1;
  if (is_blocked_now(hex)) return fail("this version was blocked", 0);
  if (find_payload(id, version, &payload)) {
    if (strcmp(hex, payload.sha256)) {
      report("[saver] ERROR: hash mismatch, got %s\n", hex);
      return -1;
    }
    remember_verified(hex);
  } else if (!was_verified(hex)) {
    return fail("this saved copy was never checked, and its version is no longer listed", 0);
  }
  report("[saver] OK: ready file:%s\n", path);
  return 0;
}

static int save(const char *id, const char *version) {
  struct entry payload;
  int found = find_payload(id, version, &payload);
  if (found <= 0) return fail(found ? "this version was blocked" : "this version isn't in the signed list", 0);
  if (save_payload(id, version, payload.sha256, payload.url)) return -1;
  remember_verified(payload.sha256);
  return 0;
}

static void operate(int fd, char *args) {
  static const char head[] = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n";
  char *words[4] = {0};
  size_t count = 0;
  for (char *word; count < 4 && (word = strsep(&args, " "));) words[count++] = word;

  FILE *out = fdopen(dup(fd), "w");
  if (!out) return;
  send_all(fd, head, sizeof(head) - 1);
  pthread_mutex_lock(&work_lock);
  say = out;
  int lock = lock_files();
  if (lock >= 0) {
    const char *command = words[0];
    if (count == 3 && !strcmp(command, "save")) save(words[1], words[2]);
    else if (count == 3 && !strcmp(command, "ready")) ready(words[1], words[2]);
    else if (count == 3 && !strcmp(command, "check")) check_saved(words[1], words[2]);
    else if (count == 2 && !strcmp(command, "delete")) delete_payload(words[1]);
    else if (count == 1 && !strcmp(command, "list")) list_payloads();
    else fail("unknown command", (int)count);
    close(lock);
  }
  say = NULL;
  pthread_mutex_unlock(&work_lock);
  fclose(out);
}

// Finds a header's value in a request that ends with a zero byte. Returns its length, or -1.
static int header(const char *request, const char *name, const char **value) {
  size_t length = strlen(name);
  for (const char *line = strstr(request, "\r\n"); line; line = strstr(line, "\r\n")) {
    line += 2;
    if (strncasecmp(line, name, length) || line[length] != ':') continue;
    *value = line + length + 1;
    while (**value == ' ') (*value)++;
    return (int)strcspn(*value, "\r\n");
  }
  return -1;
}

static int header_is(const char *request, const char *name, const char *expected) {
  const char *value;
  int length = header(request, name, &value);
  return length == (int)strlen(expected) && !strncmp(value, expected, (size_t)length);
}

static void decode(char *text) {
  char *to = text;
  for (char *from = text; *from; from++) {
    if (*from == '%' && isxdigit((unsigned char)from[1]) && isxdigit((unsigned char)from[2])) {
      char hex[3] = {from[1], from[2], 0};
      *to++ = (char)strtol(hex, NULL, 16);
      from += 2;
    } else {
      *to++ = *from == '+' ? ' ' : *from;
    }
  }
  *to = 0;
}

static void handle(int fd) {
  static const uint8_t png[] = {
#embed "ok.png"
  };
  char request[8192];
  size_t size = 0;
  char *end;
  request[0] = 0;
  while (!(end = strstr(request, "\r\n\r\n"))) {
    ssize_t got = read(fd, request + size, sizeof(request) - 1 - size);
    if (got <= 0) return;
    request[size += (size_t)got] = 0;
    if (size == sizeof(request) - 1) return;
  }
  // A body can arrive together with the headers. Any website may choose its text, so it must not be read as headers.
  *end = 0;
  // Answering before the body is read can look like a dropped connection to the browser.
  const char *announced;
  long unread = header(request, "Content-Length", &announced) > 0 ? strtol(announced, NULL, 10) - (long)(size - (size_t)(end + 4 - request)) : 0;
  char unused[1024];
  while (unread > 0 && unread <= 64 * 1024) {
    ssize_t got = read(fd, unused, sizeof(unused));
    if (got <= 0) return;
    unread -= got;
  }

  // Another site can point its own name at 127.0.0.1, and its pages would then count as the same origin as this server.
  if (!header_is(request, "Host", HOST)) return answer_text(fd, "403 Forbidden", "wrong host\n");

  int post = !strncmp(request, "POST ", 5);
  if (!post && strncmp(request, "GET ", 4)) return answer_text(fd, "405 Method Not Allowed", "GET or POST only\n");
  char *path = request + (post ? 5 : 4);
  // Checked before the path is cut out, which ends the request text there. Browsers won't send this header for other sites
  // without asking first, and this server never agrees.
  const char *origin;
  int from_portal = header_is(request, "X-Payload-Portal", "1") &&
                    (header(request, "Origin", &origin) < 0 || header_is(request, "Origin", "http://" HOST));
  path[strcspn(path, " \r\n")] = 0;
  char *query = strchr(path, '?');
  if (query) *query++ = 0;

  if (post) {
    if (!from_portal) return answer_text(fd, "403 Forbidden", "not from Payload Portal\n");
    if (!strcmp(path, "/quit")) {
      answer_text(fd, "200 OK", "bye\n");
      _exit(0);
    }
    if (strcmp(path, "/saver") || !query || strncmp(query, "args=", 5)) return answer_text(fd, "404 Not Found", "not found\n");
    decode(query + 5);
    return operate(fd, query + 5);
  }
  if (!strcmp(path, "/ok.png")) return answer(fd, "200 OK", "image/png", png, sizeof(png));
  if (!strcmp(path, "/blocked.json")) return serve_blocked(fd);
  if (!strcmp(path, "/")) {
    wait_for_refresh();
    return serve_site(fd, "index.html");
  }
  serve_site(fd, path + 1);
}

static void *connection_thread(void *argument) {
  int fd = (int)(intptr_t)argument;
  struct timeval limit = {.tv_sec = 10};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof(limit));
  handle(fd);
  shutdown(fd, SHUT_WR);
  close(fd);
  return NULL;
}

static struct sockaddr_in own_address(void) {
  return (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
}

static int serve(void) {
  struct sockaddr_in address = own_address();
  int on = 1;
  int server = socket(AF_INET, SOCK_STREAM, 0);
  if (server < 0) return fail_errno("open", "socket");
  setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));
  if (bind(server, (struct sockaddr *)&address, sizeof(address)) || listen(server, 16)) {
    // The page starts this without knowing whether it already runs.
    report("[portal] OK: already running\n");
    return 0;
  }

  load_stored_release();
  add_blocked(BLOCKED_PATH);
  report("[portal] OK: serving release %lld\n", current.seq);
  say = NULL;
  // The loader's connection is our output. Letting go of it ends the browser's request.
  close(0);
  close(1);
  close(2);

  for (;;) {
    int fd = accept(server, NULL, NULL);
    if (fd < 0) {
      // Rest mode can take the socket away, and the next visit then starts a new server.
      if (errno == EINTR || errno == ECONNABORTED) continue;
      return 1;
    }
    if (start_thread(connection_thread, (void *)(intptr_t)fd)) close(fd);
  }
}

// Makes a running server give way, so the next visit starts the version that was just installed.
static void stop_running_server(void) {
  static const char quit[] = "POST /quit HTTP/1.1\r\nHost: " HOST "\r\nX-Payload-Portal: 1\r\nContent-Length: 0\r\n\r\n";
  struct sockaddr_in address = own_address();
  char reply[64];
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return;
  struct timeval limit = {.tv_sec = 5};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
  if (!connect(fd, (struct sockaddr *)&address, sizeof(address))) {
    send_all(fd, quit, sizeof(quit) - 1);
    while (read(fd, reply, sizeof(reply)) > 0) {
    }
  }
  close(fd);
}

static int install(void) {
  int lock = lock_files();
  if (lock < 0) return 1;
  load_stored_release();
  add_blocked(BLOCKED_PATH);
  int failed = refresh(INSTALL_LIMIT_SECONDS);
  close(lock);
  if (failed) return 1;
  stop_running_server();
  report("[portal] OK: installed\n");
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  signal(SIGPIPE, SIG_IGN);
  say = stdout;
  if (make_dir(PORTAL_DIR) || make_dir(PAYLOAD_DIR) || make_dir(SITE_DIR) || make_dir(RUN_DIR)) return 1;
  if (argc == 2 && !strcmp(argv[1], "install")) return install();
  return serve();
}
