#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <ps5/kernel.h>

#ifndef APP_ROOT
#define APP_ROOT "/user/app/"
#endif

#ifndef APPMETA_ROOT
#define APPMETA_ROOT "/user/appmeta/"
#endif

#define ALREADY_INSTALLED ((int)0x80990002)

#define TITLE_ID "PPTL00001"
#define TITLE_NAME "Payload Portal"
#define APP_DIR APP_ROOT TITLE_ID
#define SCE_SYS APP_DIR "/sce_sys"
#define PARAM_PATH SCE_SYS "/param.json"
#define ICON_PATH SCE_SYS "/icon0.png"

int sceAppInstUtilInitialize(void);
int sceAppInstUtilTerminate(void);
int sceAppInstUtilAppInstallAll(void *unknown);
int sceAppInstUtilAppUnInstall(const char *title_id, void *unknown1, void *unknown2);
int sceAppInstUtilAppExists(const char *title_id, uint8_t *exists);

typedef int (*install_title_dir_fn)(const char *title_id, const char *dir, void *unknown);

static const uint8_t param_json[] = {
#embed "icon/param.json"
};

static const uint8_t icon_png[] = {
#embed "build/icon0.png"
};

static int make_dir(const char *path) {
  if (mkdir(path, 0755) && errno != EEXIST) {
    printf("[icon] ERROR: mkdir %s: %s\n", path, strerror(errno));
    return -1;
  }
  return 0;
}

static int write_file(const char *path, const uint8_t *data, size_t size) {
  FILE *f = fopen(path, "wb");
  if (!f) {
    printf("[icon] ERROR: open %s: %s\n", path, strerror(errno));
    return -1;
  }
  int failed = fwrite(data, 1, size, f) != size;
  failed |= fclose(f) != 0;
  if (failed) {
    printf("[icon] ERROR: write %s: %s\n", path, strerror(errno));
    return -1;
  }
  return 0;
}

// The description of the app that is there now. Returns its length, or -1 when there is none.
static int read_param(char *text, size_t size) {
  FILE *f = fopen(PARAM_PATH, "rb");
  if (!f) {
    return -1;
  }
  size_t length = fread(text, 1, size - 1, f);
  fclose(f);
  text[length] = 0;
  return (int)length;
}

// Title IDs are unregistered, so another homebrew app could already be using ours.
static int owned_by_other_app(void) {
  char text[4096];
  return read_param(text, sizeof(text)) >= 0 && strstr(text, "\"" TITLE_NAME "\"") == NULL;
}

// An earlier version of this icon, which opens another address.
static int is_outdated(void) {
  char text[4096];
  int length = read_param(text, sizeof(text));
  return length >= 0 && ((size_t)length != sizeof(param_json) || memcmp(text, param_json, sizeof(param_json)));
}

// Returns 1 or 0, or -1 when the system doesn't say.
static int is_registered(int *error) {
  // Firmware 14.00 writes one byte; the spare room covers headers elsewhere that declare an int.
  uint8_t exists[8] = {0xFF};
  *error = sceAppInstUtilAppExists(TITLE_ID, exists);
  return *error || exists[0] > 1 ? -1 : exists[0];
}

static int uninstall(void);

static int install(void) {
  // Registering again keeps the old address, so an outdated icon has to go first. Files without an icon are simply replaced.
  int error;
  if (is_outdated() && is_registered(&error) == 1 && uninstall()) {
    return -1;
  }

  uint32_t handle;
  install_title_dir_fn install_title_dir = NULL;

  // NID of sceAppInstUtilAppInstallTitleDir, which firmware 13.00 no longer exports.
  if (!kernel_dynlib_handle(-1, "libSceAppInstUtil.sprx", &handle)) {
    install_title_dir = (install_title_dir_fn)kernel_dynlib_resolve(-1, handle, "Wudg3Xe3heE");
  }

  printf("[icon] step: write files\n");
  if (make_dir(APP_DIR) || make_dir(SCE_SYS) ||
      write_file(PARAM_PATH, param_json, sizeof(param_json)) ||
      write_file(ICON_PATH, icon_png, sizeof(icon_png))) {
    return -1;
  }

  printf("[icon] step: register app via %s\n", install_title_dir ? "AppInstallTitleDir" : "AppInstallAll");
  int err = install_title_dir ? install_title_dir(TITLE_ID, APP_ROOT, NULL)
                              : sceAppInstUtilAppInstallAll(NULL);
  printf("[icon] install returned 0x%08X\n", err);
  if (err && err != ALREADY_INSTALLED) {
    printf("[icon] ERROR: install failed\n");
    return -1;
  }

  struct stat st;
  sleep(3);
  printf("[icon] system metadata: %s\n", stat(APPMETA_ROOT TITLE_ID, &st) ? "missing" : "present");
  printf("[icon] OK: install accepted\n");
  return 0;
}

static int uninstall(void) {
  printf("[icon] step: unregister app\n");
  int err = sceAppInstUtilAppUnInstall(TITLE_ID, NULL, NULL);

  // AppInstallAll can create two records, and each uninstall removes one.
  for (int i = 0; !err && i < 2; i++) {
    sleep(1);
    if (sceAppInstUtilAppUnInstall(TITLE_ID, NULL, NULL)) {
      break;
    }
  }
  if (err) {
    // Deleting the files now could strand a broken icon.
    printf("[icon] ERROR: uninstall returned 0x%08X, files kept\n", err);
    return -1;
  }

  // The system may already have removed these.
  unlink(PARAM_PATH);
  unlink(ICON_PATH);
  rmdir(SCE_SYS);
  rmdir(APP_DIR);

  struct stat st;
  if (!stat(APP_DIR, &st)) {
    printf("[icon] ERROR: icon removed, but files remain in %s\n", APP_DIR);
    return -1;
  }
  printf("[icon] OK: icon removed\n");
  return 0;
}

static int status(void) {
  int error;
  int registered = is_registered(&error);
  if (registered < 0) {
    printf("[icon] ERROR: status unknown, returned 0x%08X\n", error);
    return -1;
  }
  // The same ID could belong to other homebrew, and then the icon isn't ours to offer or remove.
  printf("[icon] OK: %s\n", !registered ? "not installed" : owned_by_other_app() ? "used by another app" : is_outdated() ? "outdated" : "installed");
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  printf("[icon] started, pid %d\n", getpid());

  int checking = argc == 2 && !strcmp(argv[1], "status");
  int removing = argc == 2 && !strcmp(argv[1], "remove");
  if (!checking && !removing && (argc != 2 || strcmp(argv[1], "install"))) {
    printf("[icon] ERROR: expected 'install', 'remove' or 'status'\n");
    return 1;
  }
  if (!checking && owned_by_other_app()) {
    printf("[icon] ERROR: %s belongs to another app, nothing changed\n", TITLE_ID);
    return 1;
  }

  printf("[icon] step: initialize installer\n");
  int err = sceAppInstUtilInitialize();
  if (err) {
    printf("[icon] ERROR: sceAppInstUtilInitialize returned 0x%08X\n", err);
    return 1;
  }
  int result = checking ? status() : removing ? uninstall() : install();
  sceAppInstUtilTerminate();
  return result ? 1 : 0;
}
