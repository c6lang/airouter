/* 运行时 ABI 垫片：只在「单模块发射 C」时用（scripts/build_c99.sh 的
 * `-include` 参数），让 `c6_io` / `__c6_co_run` 这类由 c6c 内置运行时提供、
 * 但**只在入口 TU 里声明**的符号，在模块级 TU 里也能通过类型检查。
 *
 * 不带这个垫片时：c6c -c --emit-c src/air/app.c6 会报
 *   未声明的标识符 'c6_io' / 'C6_CO_EV_READ' / 'C6_CO_EV_WRITE'
 * 因为协程原语的声明只随入口 TU 的运行时一起发射。
 *
 * 只在 release 的 C99 路径用；普通 c6c build / c6c test 不碰它，所以不会
 * 影响原生后端的语义。常量口径与 c6c/lib/rt.c6 一致：ev 里 1=读、2=写。
 */
int c6_io(int fd, int ev);
long __c6_co_run(void);
long __c6_co_wait(void *task);
void __c6_co_destroy(void *task);

/* v2 任务/协程原语：0.7.x 的 C99 后端把 async 帧展开成对它们的调用，
 * 模块级 TU 不带入口 TU 的运行时声明，也在这里给全。 */
void *__c6_co_new2(void *body, long tsize, long fsz, void *env, long run, long val_off);
void *__c6_co_launch2(void *h);
long __c6_co_gate2(void *task, long site);
void __c6_co_suspend(void *task, long kind, long site);
long __c6_co_restore(void *task);
long __c6_co_io_wait(void *task, long fd, long ev, long site);
long __c6_co_rev(void *task);
long __c6_co_await2(void *child, void *parent);
void __c6_co_finish(void *task, long kind);
void *__c6_co_arg2(void *task);
extern long __c6_co_unwind_flag;

#define C6_CO_EV_READ 1
#define C6_CO_EV_WRITE 2
