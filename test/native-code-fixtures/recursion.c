int odd(int);
__attribute__((noinline)) int even(int n) { return n ? odd(n - 1) : 1; }
__attribute__((noinline)) int odd(int n) { return n ? even(n - 1) : 0; }
__attribute__((noinline)) int triangle(int n) { return n ? n + triangle(n - 1) : 0; }
__attribute__((noinline)) int apply(int (*f)(int), int n) { return f(n); }
int main(int argc, char **argv) { return apply(even, argc) + triangle(argc); }
