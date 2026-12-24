// Saves, lists and deletes payloads for phones, PCs and consoles without portal.elf. Runs once per command.
//
//   save <id> <version> <sha256> <url>
//   list
//   delete <id>
//
// Files are stored as <id>@<version>.elf, so the name alone identifies a payload. elfldr launches them by file:/ URI.

#include <stdio.h>
#include <string.h>

#include "files.h"

int main(int argc, char **argv) {
  const char *command = argc > 1 ? argv[1] : "";

  setvbuf(stdout, NULL, _IONBF, 0);
  say = stdout;

  if (make_dir(PORTAL_DIR) || make_dir(PAYLOAD_DIR) || lock_files() < 0) {
    return 1;
  }

  int result;
  if (argc == 6 && !strcmp(command, "save")) {
    result = save_payload(argv[2], argv[3], argv[4], argv[5]);
  } else if (argc == 2 && !strcmp(command, "list")) {
    result = list_payloads();
  } else if (argc == 3 && !strcmp(command, "delete")) {
    result = delete_payload(argv[2]);
  } else {
    result = fail("expected save, list or delete", argc);
  }
  return result ? 1 : 0;
}
