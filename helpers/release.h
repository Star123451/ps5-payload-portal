// The signed list of everything the console may show or run. Written by tools/release.ts:
//
//   sig <128 hex digits>                          Ed25519 signature of every byte after this line
//   payload-portal-release 1
//   seq <number>                                  only ever grows, so an old release can't be replayed
//   site <name> <size> <sha256>                   one file of the site
//   helper <name> <size> <sha256>                 portal.elf or icon.elf
//   payload <id> <version> <size> <sha256> <url>
//   blocked <sha256>                              a payload that must not run
#pragma once

#include <stddef.h>
#include <stdint.h>

struct entry {
  enum { SITE, HELPER, PAYLOAD, BLOCKED } kind;
  char name[81];
  char version[33];
  char sha256[65];
  char url[513];
  uint64_t size;
  uint8_t *data; // Only filled for site files that are being served.
};

struct release {
  long long seq;
  size_t count;
  struct entry *entries;
};

// Returns 0 and fills release only if the signature is ours and every line is valid. text must end with a zero byte at text[size].
int parse_release(const char *text, size_t size, const uint8_t key[32], struct release *release);
void free_release(struct release *release);
