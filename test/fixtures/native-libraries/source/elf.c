#include <string.h>

int fake_cxx(void);
int fake_abi(void);
int fake_private(void);

int stellar_exported(int x) { return x + 1; }
__attribute__((weak)) int stellar_weak(int x) { return x + 2; }
__attribute__((visibility("hidden"))) int stellar_hidden(int x) { return x * 2; }
static int stellar_local(int x) { return x - 1; }

size_t stellar_copy(char *destination, const char *source, size_t size) {
  char buffer[64];
  strncpy(buffer, source, sizeof buffer);
  return strlcpy(destination, buffer, size) + strlen(source) + stellar_local(0) + stellar_hidden(0) +
         fake_cxx() + fake_abi() + fake_private();
}
