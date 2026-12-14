int stellar_exported(int x) { return x + 1; }
__attribute__((weak)) int stellar_weak(int x) { return x + 2; }
__attribute__((visibility("hidden"))) int stellar_hidden(int x) { return x * 2; }
static int stellar_local(int x) { return x - 1; }
int stellar_sum(int x) { return stellar_local(x) + stellar_hidden(x); }
