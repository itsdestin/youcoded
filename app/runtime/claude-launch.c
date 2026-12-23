// usr/bin/claude. Anthropic's terms forbid modifying the Claude Code binary, and it names a loader
// Android lacks, so it ships unchanged as libclaude.so and runs through the bundled musl loader:
//   <loader> --argv0 claude <native-lib-dir>/libclaude.so <args>
// LOADER is fixed per package id at build time.
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef LOADER
#error "build with -DLOADER=\"/data/data/<appId>/files/usr/lib/ld-musl-aarch64.so.1\""
#endif

int main(int argc, char **argv) {
  char self[PATH_MAX];
  ssize_t n = readlink("/proc/self/exe", self, sizeof self - 1);
  if (n <= 0) { perror("claude: cannot find itself"); return 127; }
  self[n] = 0;
  char *slash = strrchr(self, '/');
  if (!slash) return 127;
  char target[PATH_MAX];
  if (snprintf(target, sizeof target, "%.*s/libclaude.so", (int)(slash - self), self) >= (int)sizeof target) return 127;

  char **nargv = calloc((size_t)argc + 5, sizeof(char *));
  if (!nargv) return 127;
  int k = 0;
  nargv[k++] = (char *)LOADER;
  nargv[k++] = "--argv0";
  nargv[k++] = "claude";
  nargv[k++] = target;
  for (int i = 1; i < argc; i++) nargv[k++] = argv[i];
  execv(LOADER, nargv);
  fprintf(stderr, "claude: could not start (%s)\n", strerror(errno));
  return 127;
}
