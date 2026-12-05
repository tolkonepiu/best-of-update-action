import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import path from 'node:path'

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** File access confined to the checked-out repository. */
export class Workspace {
  readonly root: string

  private constructor(root: string) {
    this.root = root
  }

  static async open(directory: string): Promise<Workspace> {
    return new Workspace(await realpath(directory))
  }

  /** Resolves a relative path, rejecting anything that escapes the root, including via symlinks. */
  async resolve(value: string): Promise<string> {
    if (!value || path.isAbsolute(value)) {
      throw new Error(`Expected a relative repository path: ${value}`)
    }
    const resolved = path.resolve(this.root, value)
    if (!this.contains(resolved, false)) {
      throw new Error(`Path leaves the repository: ${value}`)
    }
    if (!this.contains(await Workspace.canonical(resolved), true)) {
      throw new Error(`Symlink leaves the repository: ${value}`)
    }
    return resolved
  }

  relative(file: string): string {
    return path.relative(this.root, file)
  }

  async read(file: string): Promise<string> {
    return readFile(file, 'utf8')
  }

  async list(folder: string): Promise<string[]> {
    try {
      return await readdir(folder)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  }

  /**
   * Writes all files or none: everything is staged next to its destination
   * first, then renamed into place.
   */
  async writeAll(files: ReadonlyMap<string, string>): Promise<void> {
    const staged: { temporary: string; destination: string }[] = []
    try {
      for (const [destination, contents] of files) {
        await mkdir(path.dirname(destination), { recursive: true })
        const temporary = `${destination}.${randomUUID()}.tmp`
        staged.push({ temporary, destination })
        await writeFile(temporary, contents, { flag: 'wx' })
      }
      for (const { temporary, destination } of staged)
        await rename(temporary, destination)
    } finally {
      await Promise.all(
        staged.map(({ temporary }) => rm(temporary, { force: true }))
      )
    }
  }

  /** Rejects outputs that collide with each other or with inputs. */
  static async assertDistinct(
    inputs: readonly string[],
    outputs: readonly string[]
  ): Promise<void> {
    const sources = new Set(
      await Promise.all(inputs.map((file) => realpath(file)))
    )
    const targets = await Promise.all(outputs.map(Workspace.canonical))
    if (
      new Set(targets).size !== targets.length ||
      targets.some((file) => sources.has(file))
    ) {
      throw new Error(
        'Generated paths must be distinct and must not overwrite input files'
      )
    }
  }

  private contains(file: string, allowRoot: boolean): boolean {
    return (
      (allowRoot && file === this.root) ||
      file.startsWith(`${this.root}${path.sep}`)
    )
  }

  // Missing leaves still have a physical identity through their nearest existing ancestor.
  private static async canonical(file: string): Promise<string> {
    for (let ancestor = file; ; ancestor = path.dirname(ancestor)) {
      try {
        return path.join(
          await realpath(ancestor),
          path.relative(ancestor, file)
        )
      } catch (error) {
        if (!isMissing(error)) throw error
      }
    }
  }
}
