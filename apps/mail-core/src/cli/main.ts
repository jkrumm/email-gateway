#!/usr/bin/env bun
import { writeFile } from 'node:fs/promises'
import { runCli } from './cli.ts'
import type { CliPorts } from './ports.ts'

const ports: CliPorts = {
  env: process.env,
  cwd: process.cwd(),
  fetch: (url, headers) => fetch(url, { headers }),
  run: async (argv) => {
    const proc = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const stdout = await new Response(proc.stdout).text()
    return { exitCode: await proc.exited, stdout }
  },
  exists: (path) => Bun.file(path).exists(),
  writeFile: async (path, bytes, overwrite) => {
    try {
      await writeFile(path, bytes, { flag: overwrite ? 'w' : 'wx' })
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false
      throw error
    }
  },
  stdout: (text) => {
    process.stdout.write(text)
  },
  stderr: (text) => {
    process.stderr.write(text)
  },
}

process.exitCode = await runCli(process.argv.slice(2), ports)
