/**
 * Node-only runner for rule programs (see programs.js). Importing this module
 * registers it.
 *
 * Each run is a fresh python process (py/program_harness.py) in a fresh temp
 * dir. On macOS it runs under sandbox-exec: no network, and no file writes
 * outside that temp dir. The python is the repo's .venv (numpy, rdkit,
 * pymatgen, ase).
 *
 * Env: DL_PYTHON (default <repo>/.venv/bin/python), DL_PROGRAM_TIMEOUT_MS
 * (default 60000), DL_PROGRAM_SANDBOX=0 to run without sandbox-exec.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerProgramRunner } from './programs.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')
const HARNESS = path.join(HERE, 'py', 'program_harness.py')

function pythonPath() {
  if (process.env.DL_PYTHON) return process.env.DL_PYTHON
  const venv = path.join(REPO_ROOT, '.venv', 'bin', 'python')
  return existsSync(venv) ? venv : 'python3'
}

const useSandbox =
  process.env.DL_PROGRAM_SANDBOX !== '0' && process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')

function sandboxProfile(dir) {
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${JSON.stringify(dir)}) (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))`,
  ].join('')
}

/**
 * Run one program request in a fresh sandboxed python process.
 * @param {{mode: 'test'|'call', code: string, tests?: string, args?: object}} request
 * @returns {Promise<{ok: boolean, output?: string, error?: string, stdout?: string}>}
 */
export function runProgram(request) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'dl-program-')))
  const timeoutMs = Number(process.env.DL_PROGRAM_TIMEOUT_MS) > 0 ? Number(process.env.DL_PROGRAM_TIMEOUT_MS) : 60_000
  const pyArgs = ['-I', HARNESS]
  const [cmd, args] = useSandbox
    ? ['/usr/bin/sandbox-exec', ['-p', sandboxProfile(dir), pythonPath(), ...pyArgs]]
    : [pythonPath(), pyArgs]

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const proc = spawn(cmd, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MPLBACKEND: 'Agg' } })
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGKILL')
    }, timeoutMs)
    proc.stdout.on('data', (d) => (stdout += d))
    proc.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)))
    const finish = (result) => {
      clearTimeout(timer)
      rmSync(dir, { recursive: true, force: true })
      resolve(result)
    }
    proc.on('error', (err) => finish({ ok: false, error: `cannot start python: ${err.message}` }))
    proc.on('close', (code) => {
      if (timedOut) return finish({ ok: false, error: `timed out after ${timeoutMs} ms` })
      const line = stdout.trim().split('\n').pop()
      try {
        finish(JSON.parse(line))
      } catch {
        finish({ ok: false, error: `harness exited (${code}) without a result: ${stderr.trim().slice(-800)}` })
      }
    })
    proc.stdin.end(JSON.stringify(request))
  })
}

registerProgramRunner(runProgram)
