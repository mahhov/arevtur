const {ipcMain, session, BrowserWindow} = require('electron');
const {iconPath} = require('../../util/util');

const origin = 'https://www.pathofexile.com';
const sessionCookieName = 'POESESSID';
const rememberSeconds = 30 * 24 * 60 * 60;

// The app's own browser session for the trade site. The user logs in to the site in a plain
// browser window (no node access), and trade requests are then sent through that same session:
// same cookie store, user agent and network stack as the log in. The other way to be logged in,
// pasting a session id copied from another browser, is not accepted by the site for everyone.
class TradeSiteForMain {
	#session;
	#logInWindow;
	#logInClosed;

	constructor() {
		ipcMain.handle('trade-site-fetch', (event, request) => this.fetch(request));
		ipcMain.handle('trade-site-log-in', (event, version2) => this.logIn(version2));
	}

	get session() {
		if (!this.#session) {
			this.#session = session.fromPartition('persist:trade-site');
			// this session only shows a web site, which has no need for camera, notifications, ...
			this.#session.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
			this.#session.cookies.on('changed', (event, cookie, cause, removed) => {
				if (!removed && cookie.session && cookie.name === sessionCookieName)
					this.#remember(cookie);
			});
		}
		return this.#session;
	}

	// The site's session cookie has no expiry, and electron drops such cookies when the app exits.
	// Without this the user would have to log in again every time the app is started.
	async #remember(cookie) {
		try {
			await this.session.cookies.set({
				url: `https://${cookie.domain.replace(/^\./, '')}${cookie.path}`,
				name: cookie.name,
				value: cookie.value,
				domain: cookie.domain,
				path: cookie.path,
				secure: cookie.secure,
				httpOnly: cookie.httpOnly,
				sameSite: cookie.sameSite,
				expirationDate: Date.now() / 1000 + rememberSeconds,
			});
			await this.session.cookies.flushStore();
		} catch (e) {
			console.warn('Failed to keep the trade site session:', e);
		}
	}

	async fetch({endpoint, method = 'get', headers = {}, body}) {
		// this session's cookies are for the trade site's api only
		if (!endpoint.startsWith(`${origin}/api/trade`))
			throw new Error(`Not a trade site endpoint: ${endpoint}`);
		let response = await this.session.fetch(endpoint, {method, headers, body, credentials: 'include'});
		return {
			status: response.status,
			// the cookies stay in this session; the windows have no use for them
			headers: [...response.headers].filter(([name]) => name.toLowerCase() !== 'set-cookie'),
			body: await response.text(),
		};
	}

	// resolves when the user closes the window
	logIn(version2) {
		if (this.#logInWindow) {
			this.#logInWindow.show();
			this.#logInWindow.focus();
			return this.#logInClosed;
		}

		let window = this.#logInWindow = new BrowserWindow({
			title: 'Trade site',
			icon: iconPath,
			width: 1200,
			height: 900,
			webPreferences: {
				session: this.session,
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: true,
			},
		});
		window.setMenu(null);

		// there is no address bar, so the title says which site is asking for the log in
		let showHost = () => {
			let url = window.webContents.getURL();
			window.setTitle(`${url ? new URL(url).host : 'Trade site'} - log in, then close this window`);
		};
		window.on('page-title-updated', e => {
			e.preventDefault();
			showHost();
		});
		window.webContents.on('did-navigate', showHost);

		window.loadURL(`${origin}/trade${version2 ? 2 : ''}`);

		this.#logInClosed = new Promise(resolve => window.on('closed', async () => {
			this.#logInWindow = null;
			// the app exits without the usual shutdown, which could lose a log in made just before
			await this.session.cookies.flushStore().catch(() => 0);
			resolve();
		}));
		return this.#logInClosed;
	}
}

module.exports = new TradeSiteForMain();
