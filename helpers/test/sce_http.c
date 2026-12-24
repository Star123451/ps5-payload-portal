// The parts of the console's HTTP library that files.c uses, over libcurl. Like the console, it accepts any certificate.
#include <curl/curl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static char *body;
static size_t received, taken;
static long status;
static curl_off_t announced;
static char target[2048];

int sceNetInit(void) { return 0; }
int sceNetPoolCreate(const char *name, int size, int flags) { return (void)name, (void)size, (void)flags, 1; }
int sceNetPoolDestroy(int pool) { return (void)pool, 0; }
int sceSslInit(size_t size) { return (void)size, 1; }
int sceSslTerm(int ssl) { return (void)ssl, 0; }
int sceHttpInit(int pool, int ssl, size_t size) { return (void)pool, (void)ssl, (void)size, 1; }
int sceHttpTerm(int http) { return (void)http, 0; }
int sceHttpCreateTemplate(int http, const char *agent, int version, int proxy) { return (void)http, (void)agent, (void)version, (void)proxy, 1; }
int sceHttpDeleteTemplate(int tmpl) { return (void)tmpl, 0; }
int sceHttpsSetSslCallback(int id, void *callback, void *arg) { return (void)id, (void)callback, (void)arg, 0; }
int sceHttpSetConnectTimeOut(int id, uint32_t usec) { return (void)id, (void)usec, 0; }
int sceHttpSetRecvTimeOut(int id, uint32_t usec) { return (void)id, (void)usec, 0; }
int sceHttpDeleteConnection(int conn) { return (void)conn, 0; }
int sceHttpDeleteRequest(int request) { return (void)request, 0; }

int sceHttpCreateConnectionWithURL(int tmpl, const char *url, int keep_alive) {
  (void)tmpl, (void)url, (void)keep_alive;
  return 1;
}

int sceHttpCreateRequestWithURL(int conn, int method, const char *url, uint64_t length) {
  (void)conn, (void)method, (void)length;
  strncpy(target, url, sizeof(target) - 1);
  return 1;
}

static size_t collect(char *data, size_t size, size_t count, void *unused) {
  (void)unused;
  body = realloc(body, received + size * count);
  memcpy(body + received, data, size * count);
  received += size * count;
  return size * count;
}

int sceHttpSendRequest(int request, const void *data, size_t size) {
  (void)request, (void)data, (void)size;
  received = taken = 0;
  CURL *curl = curl_easy_init();
  curl_easy_setopt(curl, CURLOPT_URL, target);
  curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
  curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
  curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 0L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 60L);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, collect);
  CURLcode result = curl_easy_perform(curl);
  curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
  curl_easy_getinfo(curl, CURLINFO_CONTENT_LENGTH_DOWNLOAD_T, &announced);
  curl_easy_cleanup(curl);
  return result == CURLE_OK ? 0 : -(int)result;
}

int sceHttpGetStatusCode(int request, int *code) { return (void)request, *code = (int)status, 0; }

int sceHttpGetResponseContentLength(int request, int *missing, uint64_t *length) {
  (void)request;
  *missing = announced < 0;
  *length = announced < 0 ? 0 : (uint64_t)announced;
  return 0;
}

int sceHttpReadData(int request, void *data, size_t size) {
  (void)request;
  size_t left = received - taken;
  if (size > left) size = left;
  memcpy(data, body + taken, size);
  taken += size;
  return (int)size;
}
