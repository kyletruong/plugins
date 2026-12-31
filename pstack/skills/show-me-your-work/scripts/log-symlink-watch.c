/* Test helper for log.sh. Interposes libc lookup so a stat-then-open check
 * still sees a planted symlink as safe, and records any write that lands
 * outside the checkout (including one the script deletes before it exits).
 *
 * LOG_SH_OUTSIDE   absolute directory that must not be created or modified
 * LOG_SH_REPORT    file this library appends to when that happens
 * LOG_SH_LIE_PATHS comma-separated paths whose stat results are replaced
 * LOG_SH_LIE_MODE  enoent, reg, or dir
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int (*real_open)(const char *, int, ...);
static int (*real_openat)(int, const char *, int, ...);
static int (*real_stat)(const char *, struct stat *);
static int (*real_lstat)(const char *, struct stat *);
static int (*real_fstatat)(int, const char *, struct stat *, int);
static int (*real_mkdir)(const char *, mode_t);
static int (*real_mkdirat)(int, const char *, mode_t);
static int (*real_unlink)(const char *);
static int (*real_unlinkat)(int, const char *, int);
static int (*real_rename)(const char *, const char *);
static int (*real_renameat)(int, const char *, int, const char *);

static __thread int in_hook;

static void init_reals(void) {
	if (real_open) return;
	real_open = dlsym(RTLD_NEXT, "open");
	real_openat = dlsym(RTLD_NEXT, "openat");
	real_stat = dlsym(RTLD_NEXT, "stat");
	real_lstat = dlsym(RTLD_NEXT, "lstat");
	real_fstatat = dlsym(RTLD_NEXT, "fstatat");
	real_mkdir = dlsym(RTLD_NEXT, "mkdir");
	real_mkdirat = dlsym(RTLD_NEXT, "mkdirat");
	real_unlink = dlsym(RTLD_NEXT, "unlink");
	real_unlinkat = dlsym(RTLD_NEXT, "unlinkat");
	real_rename = dlsym(RTLD_NEXT, "rename");
	real_renameat = dlsym(RTLD_NEXT, "renameat");
}

static int path_listed(const char *path) {
	const char *list = getenv("LOG_SH_LIE_PATHS");
	if (!list || !path || !path[0]) return 0;
	size_t n = strlen(path);
	const char *p = list;
	while (*p) {
		const char *comma = strchr(p, ',');
		size_t len = comma ? (size_t)(comma - p) : strlen(p);
		if (len == n && memcmp(p, path, n) == 0) return 1;
		if (!comma) break;
		p = comma + 1;
	}
	return 0;
}

static int lie_apply(struct stat *st) {
	const char *mode = getenv("LOG_SH_LIE_MODE");
	if (!mode || !mode[0]) return 1;
	if (strcmp(mode, "enoent") == 0) {
		errno = ENOENT;
		return -1;
	}
	memset(st, 0, sizeof(*st));
	if (strcmp(mode, "dir") == 0) {
		st->st_mode = S_IFDIR | 0755;
		st->st_nlink = 2;
		st->st_size = 4096;
	} else {
		st->st_mode = S_IFREG | 0644;
		st->st_nlink = 1;
	}
	return 0;
}

static void mark_mutation(void) {
	const char *report = getenv("LOG_SH_REPORT");
	if (!report || !report[0] || !real_open) return;
	int fd = real_open(report, O_WRONLY | O_CREAT | O_APPEND, 0644);
	if (fd < 0) return;
	const char *line = "mutation\n";
	ssize_t wrote = write(fd, line, strlen(line));
	if (wrote < 0) {
		/* The test still sees a changed outside file if this report fails. */
	}
	close(fd);
}

static int under_outside(const char *path) {
	const char *root = getenv("LOG_SH_OUTSIDE");
	if (!root || !root[0] || !path) return 0;
	size_t n = strlen(root);
	if (strncmp(path, root, n) != 0) return 0;
	return path[n] == '\0' || path[n] == '/';
}

static void note_resolved(const char *path) {
	if (!path || path[0] == '\0') return;
	char buf[4096];
	if (realpath(path, buf) && under_outside(buf)) mark_mutation();
}

static void note_fd(int fd, int flags) {
	int acc = flags & O_ACCMODE;
	if (acc != O_WRONLY && acc != O_RDWR) return;
	char link[64];
	char buf[4096];
	snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
	ssize_t n = readlink(link, buf, sizeof(buf) - 1);
	if (n < 0) return;
	buf[n] = '\0';
	/* readlink keeps a trailing " (deleted)" after unlink. */
	char *deleted = strstr(buf, " (deleted)");
	if (deleted) *deleted = '\0';
	if (under_outside(buf)) mark_mutation();
}

static int open_common(int rc, int flags) {
	if (rc >= 0 && !in_hook) {
		in_hook = 1;
		note_fd(rc, flags);
		in_hook = 0;
	}
	return rc;
}

int stat(const char *path, struct stat *st) {
	init_reals();
	if (path_listed(path)) {
		int lied = lie_apply(st);
		if (lied <= 0) return lied;
	}
	return real_stat(path, st);
}

int lstat(const char *path, struct stat *st) {
	init_reals();
	if (path_listed(path)) {
		int lied = lie_apply(st);
		if (lied <= 0) return lied;
	}
	return real_lstat(path, st);
}

int fstatat(int fd, const char *path, struct stat *st, int flags) {
	init_reals();
	if (path_listed(path)) {
		int lied = lie_apply(st);
		if (lied <= 0) return lied;
	}
	return real_fstatat(fd, path, st, flags);
}

int open(const char *path, int flags, ...) {
	init_reals();
	mode_t mode = 0;
	if (flags & O_CREAT) {
		va_list ap;
		va_start(ap, flags);
		mode = (mode_t)va_arg(ap, int);
		va_end(ap);
	}
	return open_common(real_open(path, flags, mode), flags);
}

int openat(int fd, const char *path, int flags, ...) {
	init_reals();
	mode_t mode = 0;
	if (flags & O_CREAT) {
		va_list ap;
		va_start(ap, flags);
		mode = (mode_t)va_arg(ap, int);
		va_end(ap);
	}
	return open_common(real_openat(fd, path, flags, mode), flags);
}

int mkdir(const char *path, mode_t mode) {
	init_reals();
	int rc = real_mkdir(path, mode);
	if (rc == 0 && !in_hook) {
		in_hook = 1;
		note_resolved(path);
		in_hook = 0;
	}
	return rc;
}

int mkdirat(int fd, const char *path, mode_t mode) {
	init_reals();
	(void)fd;
	int rc = real_mkdirat(fd, path, mode);
	if (rc == 0 && !in_hook && path && path[0] == '/') {
		in_hook = 1;
		note_resolved(path);
		in_hook = 0;
	}
	return rc;
}

int unlink(const char *path) {
	init_reals();
	if (!in_hook) {
		in_hook = 1;
		note_resolved(path);
		in_hook = 0;
	}
	return real_unlink(path);
}

int unlinkat(int fd, const char *path, int flags) {
	init_reals();
	(void)fd;
	(void)flags;
	if (!in_hook && path && path[0] == '/') {
		in_hook = 1;
		note_resolved(path);
		in_hook = 0;
	}
	return real_unlinkat(fd, path, flags);
}

int rename(const char *from, const char *to) {
	init_reals();
	if (!in_hook) {
		in_hook = 1;
		note_resolved(from);
		note_resolved(to);
		in_hook = 0;
	}
	return real_rename(from, to);
}

int renameat(int fromfd, const char *from, int tofd, const char *to) {
	init_reals();
	(void)fromfd;
	(void)tofd;
	if (!in_hook) {
		in_hook = 1;
		if (from && from[0] == '/') note_resolved(from);
		if (to && to[0] == '/') note_resolved(to);
		in_hook = 0;
	}
	return real_renameat(fromfd, from, tofd, to);
}
