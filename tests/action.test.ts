import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'yaml'

function assertSetupNode(step: { uses: string; with: unknown }) {
  assert.match(step.uses, /^actions\/setup-node@\S+$/)
  assert.deepEqual(step.with, {
    'node-version': '24',
    'package-manager-cache': false
  })
}

for (const ref of ['v6', '0123456789abcdef0123456789abcdef01234567']) {
  test(`setup-node contract accepts ${ref}`, () => {
    assertSetupNode({
      uses: `actions/setup-node@${ref}`,
      with: { 'node-version': '24', 'package-manager-cache': false }
    })
  })
}

test('composite action installs locally and runs native source in the consumer workspace', async () => {
  const action = parse(
    await readFile(new URL('../action.yml', import.meta.url), 'utf8')
  )
  assert.deepEqual(Object.keys(action.inputs), ['github_key', 'projects_file'])
  assert.equal(action.inputs.github_key.default, '${{ github.token }}')
  assert.equal(action.inputs.projects_file.default, 'projects.yaml')
  assert.equal(action.runs.using, 'composite')
  assert.equal(action.runs.steps.length, 3)
  const [setup, install, generate] = action.runs.steps
  assertSetupNode(setup)
  assert.deepEqual(install, {
    shell: 'bash',
    'working-directory': '${{ github.action_path }}',
    run: 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund'
  })
  assert.deepEqual(generate, {
    id: 'generate',
    shell: 'bash',
    'working-directory': '${{ github.workspace }}',
    env: {
      INPUT_GITHUB_KEY: '${{ inputs.github_key }}',
      INPUT_PROJECTS_FILE: '${{ inputs.projects_file }}'
    },
    run: 'node "$GITHUB_ACTION_PATH/src/index.ts"'
  })
  assert.deepEqual(Object.keys(action.outputs), [
    'output_file',
    'history_file',
    'updates_file',
    'project_count'
  ])
  for (const [name, output] of Object.entries(action.outputs)) {
    assert.equal(
      (output as { value: string }).value,
      `\${{ steps.${generate.id}.outputs.${name} }}`
    )
  }
})
