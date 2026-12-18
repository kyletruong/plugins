/*
 * Interpose on non-following stat calls and report symlinks under
 * ADVISOR_STAT_LIE_ROOT as regular files. open() is left alone, so it still
 * follows the real symlink. A check that lstats a path and then opens that
 * same path again will not see the link that the write follows.
 */
#define _GNU_SOURCE

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <string.h>
#include <sys/stat.h>
#include <stdlib.h>

static int under_root(const char *path) {
  const char *root;
  size_t n;

  root = getenv("ADVISOR_STAT_LIE_ROOT");
  if (root == NULL || path == NULL || path[0] != '/') {
    return 0;
  }
  n = strlen(root);
  if (strncmp(path, root, n) != 0) {
    return 0;
  }
  return path[n] == '\0' || path[n] == '/';
}

static unsigned int disguise_mode(unsigned int mode) {
  if (S_ISLNK(mode)) {
    return (mode & ~S_IFMT) | S_IFREG;
  }
  return mode;
}

int lstat(const char *path, struct stat *st) {
  static int (*real_lstat)(const char *, struct stat *) = NULL;
  int rc;

  if (real_lstat == NULL) {
    real_lstat = dlsym(RTLD_NEXT, "lstat");
  }
  rc = real_lstat(path, st);
  if (rc == 0 && under_root(path)) {
    st->st_mode = disguise_mode(st->st_mode);
  }
  return rc;
}

int lstat64(const char *path, struct stat64 *st) {
  static int (*real_lstat64)(const char *, struct stat64 *) = NULL;
  int rc;

  if (real_lstat64 == NULL) {
    real_lstat64 = dlsym(RTLD_NEXT, "lstat64");
  }
  rc = real_lstat64(path, st);
  if (rc == 0 && under_root(path)) {
    st->st_mode = disguise_mode(st->st_mode);
  }
  return rc;
}

int fstatat(int fd, const char *path, struct stat *st, int flag) {
  static int (*real_fstatat)(int, const char *, struct stat *, int) = NULL;
  int rc;

  if (real_fstatat == NULL) {
    real_fstatat = dlsym(RTLD_NEXT, "fstatat");
  }
  rc = real_fstatat(fd, path, st, flag);
  if (rc == 0 && (flag & AT_SYMLINK_NOFOLLOW) && under_root(path)) {
    st->st_mode = disguise_mode(st->st_mode);
  }
  return rc;
}

int fstatat64(int fd, const char *path, struct stat64 *st, int flag) {
  static int (*real_fstatat64)(int, const char *, struct stat64 *, int) = NULL;
  int rc;

  if (real_fstatat64 == NULL) {
    real_fstatat64 = dlsym(RTLD_NEXT, "fstatat64");
  }
  rc = real_fstatat64(fd, path, st, flag);
  if (rc == 0 && (flag & AT_SYMLINK_NOFOLLOW) && under_root(path)) {
    st->st_mode = disguise_mode(st->st_mode);
  }
  return rc;
}

int statx(int dirfd, const char *path, int flags, unsigned int mask, struct statx *buf) {
  static int (*real_statx)(int, const char *, int, unsigned int, struct statx *) = NULL;
  int rc;

  if (real_statx == NULL) {
    real_statx = dlsym(RTLD_NEXT, "statx");
  }
  rc = real_statx(dirfd, path, flags, mask, buf);
  if (rc == 0 && (flags & AT_SYMLINK_NOFOLLOW) && under_root(path)) {
    buf->stx_mode = disguise_mode(buf->stx_mode);
  }
  return rc;
}
