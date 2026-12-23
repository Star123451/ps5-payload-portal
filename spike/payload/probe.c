#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

#define STR_(x) #x
#define STR(x) STR_(x)

__asm__(".section .rodata\n"
        ".global blob\n"
        ".global blob_end\n"
        ".align 16\n"
        "blob:\n"
        ".incbin \"" STR(BLOB_FILE) "\"\n"
        "blob_end:\n"
        ".previous\n");

extern const uint32_t blob[];
extern const uint32_t blob_end[];

int main(int argc, char **argv) {
  size_t words = blob_end - blob;
  size_t bad = 0;
  size_t first_bad = 0;
  uint32_t state = 1;

  setvbuf(stdout, NULL, _IONBF, 0);
  printf("[probe] started, pid %d\n", getpid());
  for (int i = 1; i < argc; i++) {
    printf("[probe] arg %d: %s\n", i, argv[i]);
  }

  // Must match gen-blob.ts.
  for (size_t i = 0; i < words; i++) {
    state = state * 1664525u + 1013904223u;
    if (blob[i] != state && !bad++) {
      first_bad = i;
    }
  }

  if (bad) {
    printf("[probe] CORRUPT: %zu of %zu words wrong, first at byte %zu\n", bad, words, first_bad * 4);
  } else {
    printf("[probe] INTACT: %zu bytes verified\n", words * 4);
  }

  // Spaced output shows whether the browser streams the log or buffers it.
  for (int i = 1; i <= 3; i++) {
    sleep(1);
    printf("[probe] tick %d/3\n", i);
  }

  printf("[probe] done\n");
  return bad ? 1 : 0;
}
