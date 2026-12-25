import { cpSync, mkdirSync } from 'node:fs'

const src = new URL('../src/web', import.meta.url)
const dest = new URL('../dist/web', import.meta.url)

mkdirSync(dest, { recursive: true })
cpSync(src, dest, { recursive: true })
