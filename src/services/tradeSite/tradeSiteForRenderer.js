const {ipcRenderer} = require('electron');
const nodeFetch = require('node-fetch');
const Emitter = require('../../util/Emitter');
const configData = require('../config/configData');
const apiConstants = require('../apiConstants');

// How a trade request reaches the trade site:
// - with a session id: as before, the id is sent as a cookie
// - after the user has used the log in window: through the app's own trade site session, see
//   tradeSiteForMain
// - otherwise: as before, without a log in
class TradeSiteForRenderer extends Emitter {
	// returns the parts of a node-fetch response that the trade queries use
	async fetch(sessionId, endpoint, options) {
		let headers = apiConstants.createRequestHeader(sessionId);
		if (sessionId || !configData.config.tradeSiteLogIn)
			return nodeFetch(endpoint, {...options, headers});

		// the app's session sends its own cookies and user agent
		let {Cookie, 'User-Agent': userAgent, ...sessionHeaders} = headers;
		let response = await ipcRenderer.invoke('trade-site-fetch', {endpoint, ...options, headers: sessionHeaders});

		let responseHeaders = Object.fromEntries(response.headers);
		if ('x-rate-limit-rules' in responseHeaders)
			this.emit('logged-in', responseHeaders['x-rate-limit-rules'].includes('Account'));

		return {
			status: response.status,
			headers: response.headers,
			json: async () => {
				try {
					return JSON.parse(response.body);
				} catch (e) {
					// e.g. a page asking for a human check, which the log in window can show
					return {
						error: {
							message: `The trade site answered with a page instead of data (status ${response.status}${
								responseHeaders['cf-mitigated'] ? `, ${responseHeaders['cf-mitigated']}` : ''}).`,
							logIn: true,
						},
					};
				}
			},
		};
	}

	// resolves when the user closes the log in window
	logIn(version2) {
		return ipcRenderer.invoke('trade-site-log-in', version2);
	}
}

module.exports = new TradeSiteForRenderer();
