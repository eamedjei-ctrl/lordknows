// Ask in the terminal without showing what is typed or pasted.
export function askHidden(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(question);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let value = '';
    stdin.on('data', function read(chunk) {
      if (chunk.includes('\u0003')) { stdout.write('\n'); process.exit(1); }
      if (chunk === '\u007f') { value = value.slice(0, -1); return; }
      // only a lone Enter finishes: a pasted message may contain line breaks
      if (chunk === '\r' || chunk === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', read); stdout.write('\n'); resolve(value); return; }
      value += chunk;
    });
  });
}
