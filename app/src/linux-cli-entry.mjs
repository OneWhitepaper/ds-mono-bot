import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import harness from '@deepseek-ai/dsh/package.json' with { type: 'json' }

const manifest = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))
process.stdout.write(resolve(dirname(manifest), harness.bin.dsh))
