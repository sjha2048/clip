import { Database } from "bun:sqlite";
import path from "node:path";

/**
 * Exclusive ownership of a state directory for as long as the process lives. SQLite holds an OS
 * file lock, which the system releases even if the daemon is killed.
 */
export class DaemonLock {
  private constructor(private readonly db: Database) {}

  static tryAcquire(stateDir: string, fileName = "daemon.lock"): DaemonLock | undefined {
    const db = new Database(path.join(stateDir, fileName), { create: true });
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
      return new DaemonLock(db);
    } catch (error) {
      db.close();
      if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") return undefined;
      throw error;
    }
  }

  release(): void {
    this.db.close();
  }
}
