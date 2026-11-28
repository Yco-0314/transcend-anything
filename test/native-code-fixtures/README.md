# Native call fixtures

The source defines five functions, one indirect call site, a self-call and a mutually recursive pair. The tests use the linked images as decoder input and never execute them. Linking again with `-s` removes names while preserving unwind ranges.

From this directory the four images can be generated with Clang and GNU-flavor LLD. The recorded toolchain used Apple clang 21.0.0 (clang-2100.1.1.101) and LLD 21.1.8.

```sh
out=$(mktemp -d)
for arch in x86_64 aarch64; do
  clang -target "$arch-unknown-linux-gnu" -O0 -funwind-tables -ffreestanding -fno-stack-protector -c recursion.c -o "$out/$arch.o"
  ld.lld --build-id=none -e main "$out/$arch.o" -o "$arch.elf"
  ld.lld --build-id=none -s -e main "$out/$arch.o" -o "$arch-stripped.elf"
done
chmod 644 ./*.elf
```

The equivalent linker invocation with the Rust-distributed LLD is `rust-lld -flavor gnu`. Clang or linker upgrades can change instruction selection or layout. The assertions compare the recovered graph with the calls in the C source.
