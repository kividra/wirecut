import fs from 'node:fs'
import path from 'node:path'
import util from 'node:util'
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  shell,
} from 'electron'
import {
  type RunningWirecutServer,
  startWirecutServer,
} from '../server/index.ts'
import { DEFAULT_PORT } from '../shared/constants.ts'

const LOG_MAX_BYTES = 512 * 1024
const MAIN_WINDOW_WIDTH = 1360
const MAIN_WINDOW_HEIGHT = 880
const MAIN_WINDOW_MIN_WIDTH = 960
const MAIN_WINDOW_MIN_HEIGHT = 640
const WINDOW_REVEAL_TIMEOUT_MS = 2500

let mainWindow: BrowserWindow | null = null
let runningServer: RunningWirecutServer | null = null
let isQuitting = false
let logFileInitialized = false

// Prevent multiple Wirecut desktop instances from fighting over SQLite / ports
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

function setupFileLogging(userDataDir: string): void {
  if (logFileInitialized) return
  logFileInitialized = true
  const logPath = path.join(userDataDir, 'wirecut.log')

  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > LOG_MAX_BYTES) {
      fs.writeFileSync(logPath, '', 'utf8')
    }
  } catch {
    // ignore log rotation failures
  }

  const writeLine = (level: string, args: unknown[]) => {
    try {
      const formatted = util.format(...args)
      fs.appendFileSync(
        logPath,
        `[${new Date().toISOString()}] [${level}] ${formatted}\n`,
        'utf8'
      )
    } catch {
      // never crash the app because of logging
    }
  }

  const origWarn = console.warn.bind(console)
  const origError = console.error.bind(console)
  console.warn = (...args: unknown[]) => {
    writeLine('WARN', args)
    origWarn(...args)
  }
  console.error = (...args: unknown[]) => {
    writeLine('ERROR', args)
    origError(...args)
  }

  process.on('uncaughtException', (err) => {
    writeLine('UNCAUGHT', [err])
  })
  process.on('unhandledRejection', (reason) => {
    writeLine('UNHANDLED_REJECTION', [reason])
  })
}

function configureUserDataPaths(): { dbPath: string; modelsDir: string; userDataDir: string } {
  const userDataDir = app.getPath('userData')
  const dbPath = process.env.WIRECUT_DB || path.join(userDataDir, 'wirecut.db')
  const modelsDir = process.env.HF_HOME || path.join(userDataDir, 'models')

  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  fs.mkdirSync(modelsDir, { recursive: true })
  setupFileLogging(userDataDir)

  process.env.WIRECUT_DB = dbPath
  process.env.HF_HOME = modelsDir
  if (app.isPackaged) {
    process.env.NODE_ENV = 'production'
  }

  return { dbPath, modelsDir, userDataDir }
}

async function bootLocalServer(dbPath: string): Promise<RunningWirecutServer> {
  const staticDir = path.join(app.getAppPath(), 'web', 'dist')
  const preferredPort = Number(process.env.PORT || DEFAULT_PORT)

  try {
    return await startWirecutServer({
      port: preferredPort,
      hostname: '127.0.0.1',
      dbPath,
      staticDir,
    })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EADDRINUSE' || code === 'EACCES') {
      // Automatically fall back to an ephemeral free port on 127.0.0.1
      return startWirecutServer({
        port: 0,
        hostname: '127.0.0.1',
        dbPath,
        staticDir,
      })
    }
    throw err
  }
}

function buildAppMenu(userDataDir: string, serverUrl: string): Menu {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Data Folder',
          click: () => {
            void shell.openPath(userDataDir)
          },
        },
        {
          label: 'Open RSS Feed in Browser',
          click: () => {
            void shell.openExternal(`${serverUrl}/feed.xml`)
          },
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit Wirecut' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Wirecut on GitHub',
          click: () => {
            void shell.openExternal('https://github.com/kividra/wirecut')
          },
        },
      ],
    },
  ]

  return Menu.buildFromTemplate(template)
}

function isLocalAppUrl(targetUrl: string, serverOrigin: string): boolean {
  try {
    const parsed = new URL(targetUrl)
    return parsed.origin === serverOrigin
  } catch {
    return false
  }
}

function createMainWindow(serverUrl: string): BrowserWindow {
  const serverOrigin = new URL(serverUrl).origin
  const iconCandidate = path.join(app.getAppPath(), 'build', 'icon.png')

  const win = new BrowserWindow({
    width: MAIN_WINDOW_WIDTH,
    height: MAIN_WINDOW_HEIGHT,
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
    title: 'Wirecut',
    backgroundColor: '#0b0d11',
    show: false,
    autoHideMenuBar: true,
    icon: fs.existsSync(iconCandidate) ? iconCandidate : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  // Open external links (articles, HN/Reddit/Lobsters threads, /feed.xml) in the OS browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(url)
      }
    } catch {
      // ignore invalid URLs
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (!isLocalAppUrl(url, serverOrigin)) {
      event.preventDefault()
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          void shell.openExternal(url)
        }
      } catch {
        // ignore invalid URLs
      }
    }
  })

  let shown = false
  const reveal = () => {
    if (shown || win.isDestroyed()) return
    shown = true
    win.show()
  }

  win.once('ready-to-show', reveal)
  setTimeout(reveal, WINDOW_REVEAL_TIMEOUT_MS).unref()

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
    }
  })

  void win.loadURL(serverUrl)
  return win
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    try {
      const { dbPath, userDataDir } = configureUserDataPaths()
      runningServer = await bootLocalServer(dbPath)
      Menu.setApplicationMenu(buildAppMenu(userDataDir, runningServer.url))
      mainWindow = createMainWindow(runningServer.url)
    } catch (err) {
      const message =
        err instanceof Error ? `${err.message}\n\n${err.stack ?? ''}` : String(err)
      dialog.showErrorBox('Wirecut failed to start', message)
      app.quit()
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && runningServer) {
      mainWindow = createMainWindow(runningServer.url)
    }
  })

  app.on('window-all-closed', () => {
    if (!isQuitting && process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    if (!runningServer) {
      // If we are still waiting on an in-flight server.close(), block premature exit
      if (isQuitting) event.preventDefault()
      return
    }
    event.preventDefault()
    isQuitting = true
    const serverToClose = runningServer
    runningServer = null
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy()
      mainWindow = null
    }
    void serverToClose.close().finally(() => {
      isQuitting = false
      app.quit()
    })
  })
}
