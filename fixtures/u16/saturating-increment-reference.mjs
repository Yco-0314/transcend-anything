// The reference clamps the mathematical sum before converting it to a u16.
const table = Buffer.alloc(65536 * 2);
for (let input = 0; input < 65536; input++) {
  table.writeUInt16LE(Math.min(input + 1, 255), 2 * input);
}
process.stdout.write(table);
