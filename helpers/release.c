#include "release.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "files.h"
#include "monocypher/monocypher-ed25519.h"

#define SIG_LINE (4 + 128 + 1)
#define MAX_ENTRIES 4096

static int hex_digit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

static int parse_entry(char *line, struct entry *entry) {
  char extra;
  unsigned long long size;
  if (!strncmp(line, "blocked ", 8)) {
    entry->kind = BLOCKED;
    return sscanf(line, "blocked %64s %c", entry->sha256, &extra) == 1 && valid_sha256(entry->sha256) ? 0 : -1;
  }
  if (!strncmp(line, "payload ", 8)) {
    entry->kind = PAYLOAD;
    if (sscanf(line, "payload %80s %32s %llu %64s %512s %c", entry->name, entry->version, &size, entry->sha256, entry->url, &extra) != 5) return -1;
    if (!valid_name(entry->version, 32) || strncmp(entry->url, "https://", 8)) return -1;
  } else {
    entry->kind = !strncmp(line, "site ", 5) ? SITE : HELPER;
    if (sscanf(line, entry->kind == SITE ? "site %80s %llu %64s %c" : "helper %80s %llu %64s %c", entry->name, &size, entry->sha256, &extra) != 3) return -1;
  }
  entry->size = size;
  return valid_name(entry->name, entry->kind == PAYLOAD ? 64 : 80) && valid_sha256(entry->sha256) && size ? 0 : -1;
}

int parse_release(const char *text, size_t size, const uint8_t key[32], struct release *release) {
  uint8_t signature[64];
  char extra;

  memset(release, 0, sizeof(*release));
  if (size <= SIG_LINE || strlen(text) != size || strncmp(text, "sig ", 4) || text[SIG_LINE - 1] != '\n') return -1;
  for (int i = 0; i < 64; i++) {
    int high = hex_digit(text[4 + i * 2]), low = hex_digit(text[5 + i * 2]);
    if (high < 0 || low < 0) return -1;
    signature[i] = (uint8_t)(high << 4 | low);
  }
  const char *body = text + SIG_LINE;
  // Nothing below may look at the body before this line has accepted it.
  if (crypto_ed25519_check(signature, key, (const uint8_t *)body, size - SIG_LINE)) return -1;

  char *copy = strdup(body);
  release->entries = calloc(MAX_ENTRIES, sizeof(struct entry));
  int failed = !copy || !release->entries;
  int number = 0;
  char *rest = copy;
  for (char *line; !failed && (line = strsep(&rest, "\n")); number++) {
    if (number == 0) failed = strcmp(line, "payload-portal-release 1");
    else if (number == 1) failed = sscanf(line, "seq %lld%c", &release->seq, &extra) != 1 || release->seq <= 0;
    else if (!*line) break;
    // Lines of a kind this version doesn't know are for newer helpers.
    else if (strncmp(line, "site ", 5) && strncmp(line, "helper ", 7) && strncmp(line, "payload ", 8) && strncmp(line, "blocked ", 8)) continue;
    else failed = release->count == MAX_ENTRIES || parse_entry(line, &release->entries[release->count++]);
  }
  free(copy);
  if (failed || number < 2) {
    free_release(release);
    return -1;
  }
  return 0;
}

void free_release(struct release *release) {
  for (size_t i = 0; i < release->count; i++) free(release->entries[i].data);
  free(release->entries);
  memset(release, 0, sizeof(*release));
}
