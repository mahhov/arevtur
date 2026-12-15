const {XElement, importUtil} = require('xx-element');
const {template, name} = importUtil(__filename);
const {shell} = require('electron');
const configForRenderer = require('../../../services/config/configForRenderer');
const apiConstants = require('../../../services/apiConstants');
const TradeQuery = require('../../../services/tradeQuery/TradeQuery');
const UnifiedQueryParams = require('../../../services/UnifiedQueryParams');
const pobApi = require('../../../services/pobApi/pobApi');
const {minIndex, unique, escapeRegex} = require('../../../util/util');
const appData = require('../../../services/appData');
const BugReport = require('../../../services/BugReport');
const TradeQueryQueue = require('../../../services/tradeQuery/TradeQueryQueue');
const tradeSite = require('../../../services/tradeSite/tradeSiteForRenderer');
const googleAnalyticsForRenderer = require('../../../services/googleAnalytics/googleAnalyticsForRenderer');

let timestamp = () => {
	let date = new Date();
	return date.toLocaleDateString();
};

customElements.define(name, class Inputs extends XElement {
	static get attributeTypes() {
		return {};
	}

	static get htmlTemplate() {
		return template;
	}

	connectedCallback() {
		configForRenderer.addListener('change', config => this.onConfigChange(config));

		this.inputSetIndex = Number(localStorage.getItem('input-set-index')) || 0;
		// todo[high] try catch JSON.parse
		this.inputSets = JSON.parse(localStorage.getItem('input-sets')) || [{name: null}];
		this.sharedWeightEntries = JSON.parse(localStorage.getItem('shared-weight-entries')) || [];

		this.$('#version-input').autocompletes = ['PoE 1', 'PoE 2'];
		this.$('#version-input').addEventListener('change', () => this.store());
		this.$('#league-input').addEventListener('change', () => this.store());
		this.$('#session-id-input').addEventListener('change', () => {
			this.setSessionIdRejected('');
			this.store();
		});
		this.$('#trade-site-log-in-button').addEventListener('click', () => {
			// a session id would be used instead of this log in
			this.$('#session-id-input').value = '';
			this.setSessionIdRejected('');
			configForRenderer.config = {sessionId: '', tradeSiteLogIn: true};
			tradeSite.logIn(this.isVersion2);
		});
		tradeSite.addListener('logged-in', loggedIn =>
			this.$('#trade-site-log-in-button').classList.toggle('valid', loggedIn));

		this.$('#bug-report-button').addEventListener('click', async () =>
			(await BugReport.fromCurrentState()).toDownload());
		this.$('#bug-report-button').addEventListener('dragover', e => e.preventDefault());
		this.$('#bug-report-button').addEventListener('drop', e => {
			e.preventDefault();
			if (!appData.isDev)
				return;
			let reader = new FileReader();
			reader.addEventListener('load', async () =>
				(await BugReport.fromDownload(reader.result))?.toCurrentState());
			reader.addEventListener('error', e =>
				console.warn('BugReport, failed to read bugReport.json:', e));
			reader.readAsText(e.dataTransfer.files[0]);
		});

		pobApi.addListener('not-ready', () => {
			this.$('#loaded-pob-status').classList.add('invalid');
			this.$('#loaded-pob-status #queue-length').textContent = '';
		});
		pobApi.addListener('busy', queueLength => {
			this.$('#loaded-pob-status').classList.remove('invalid');
			this.$('#loaded-pob-status').classList.toggle('valid', !queueLength);
			this.$('#loaded-pob-status #queue-length').textContent =
				queueLength ? `(${queueLength})` : '';
		});

		// todo[medium] sometimes returns 'error 6 / forbidden'
		this.$('#input-imports').addEventListener('import-url', async e => {
			let apiQueryParams =
				await TradeQuery.fromApiHtmlUrl(this.$('#session-id-input').value, e.detail);
			let unifiedQueryParams = await UnifiedQueryParams.fromApiQueryParams(apiQueryParams);
			this.addInputSet(`imported from URL ${timestamp()}`, unifiedQueryParams);
		});

		this.$('#input-imports').addEventListener('import-item-text', async e => {
			let lines = e.detail
				.split('\n')
				.map(line => line.trim())
				.filter(line => line);
			let unifiedQueryParams = await UnifiedQueryParams.fromItemText(lines);
			this.addInputSet(`imported from text ${timestamp()}`, unifiedQueryParams);
		});

		this.$('#input-imports').addEventListener('import-weight-list', e => {
			let weights = e.detail.split('\n');
			this.inputSets[this.inputSetIndex].unifiedQueryParams.weightEntries
				.filter(weightEntry => !weightEntry.locked)
				.forEach((weightEntry, i) => weightEntry.weight = Number(weights[i]) || 0);
			this.setInputSetIndex(this.inputSetIndex);
			this.store();
		});

		this.$('#input-set-list').addEventListener('arrange', e => {
			let [removed] = this.inputSets.splice(e.detail.from, 1);
			this.inputSets.splice(e.detail.to, 0, removed);
			this.store();
		});
		this.$('#add-input-set-button').addEventListener('click', e => {
			this.inputSets.push({name: null, tradeQueries: []});
			this.addInputSetEl();
			this.setInputSetIndex(this.inputSets.length - 1);
			this.store();
		});
		this.$('#duplicate-input-set-button').addEventListener('click', e => {
			let name = this.inputSets[this.inputSetIndex].name ?
				`${this.inputSets[this.inputSetIndex].name} (copy)` : null;
			this.addInputSet(name, this.inputSets[this.inputSetIndex].unifiedQueryParams);
		});
		this.$('#clear-all-input-sets-button').addEventListener('click', e => {
			this.clearChildren('#input-set-list');
			this.inputSets = [{name: null}];
			this.addInputSetEl();
			this.setInputSetIndex(0);
			this.store();
		});

		this.$('#input-trade-params').addEventListener('change', () => {
			let unifiedQueryParams = this.$('#input-trade-params').unifiedQueryParams;
			this.inputSets[this.inputSetIndex].unifiedQueryParams = unifiedQueryParams;
			this.sharedWeightEntries = unifiedQueryParams.sharedWeightEntries;
			this.store();
			let indexSetEls = [...this.$('#input-set-list').children];
			indexSetEls[this.inputSetIndex].name = Inputs.inputSetName(this.inputSets[this.inputSetIndex]);
		});

		this.tradeQueryQueue = new TradeQueryQueue();
		this.tradeQueryQueue.addListener('items', items =>
			this.emit('add-items', {clear: false, items}));
		this.tradeQueryQueue.addListener('progress', arg =>
			this.emit('progress', arg));
		this.tradeQueryQueue.addListener('error', error => {
			console.error('TradeQuery error', error);
			// The trade site treated the search as not logged in. Say so on the input instead of
			// clearing it: a silently emptied input doesn't tell the user what was wrong with the
			// id they entered.
			if (error?.logIn || error?.message?.includes('Logging in'))
				this.setSessionIdRejected(error.message);
		});

		document.addEventListener('keydown', e => {
			if (e.key === 'Enter' && e.ctrlKey)
				this.onSubmit(e.altKey);
			if (e.key === 'r' && e.ctrlKey)
				window.location.reload();
		});
		this.$('#search-button').addEventListener('click', e => this.onSubmit(e.altKey));
		this.$('#cancel-button').addEventListener('click', e => {
			let inputSets = e.altKey ? this.inputSets : [this.inputSets[this.inputSetIndex]];
			inputSets
				.flatMap(inputSet => inputSet.tradeQueries)
				.forEach(tradeQuery => tradeQuery.stop());
		});
		this.$('#search-in-browser-button').addEventListener('click', async () => {
			googleAnalyticsForRenderer.emit('SearchBrowser');
			shell.openExternal(await (await this.finalizeTradeQuery())[0].toApiHtmlUrl());
		});

		this.inputSets.forEach(inputSet => {
			let inputSetEl = this.addInputSetEl();
			inputSetEl.name = Inputs.inputSetName(inputSet);
		});
		this.setInputSetIndex(this.inputSetIndex);
	}

	get isVersion2() {
		return this.$('#version-input').value === this.$('#version-input').autocompletes[1];
	}

	updateStatusIndicator(promise, element) {
		let version2 = this.isVersion2;
		let league = this.$('#league-input').value;
		let stillCurrent = () => league === this.$('#league-input').value && version2 === this.isVersion2;

		element.classList.add('busy');
		element.classList.remove('valid', 'invalid');
		promise
			.then(() => {
				if (stillCurrent())
					element.classList.add('valid');
			})
			.catch(() => {
				if (stillCurrent())
					element.classList.add('invalid');
			});
	}

	async onConfigChange(config) {
		this.$('#version-input').value = this.$('#version-input').autocompletes[Number(config.version2)];
		this.$('#league-input').value = config.league;
		this.$('#session-id-input').value = config.sessionId;

		this.$('#league-input').autocompletes = await apiConstants.leagues;

		this.updateStatusIndicator(
			apiConstants.leagues,
			this.$('#loaded-leagues-status'));
		this.updateStatusIndicator(
			apiConstants.types,
			this.$('#loaded-types-status'));
		this.updateStatusIndicator(
			apiConstants.properties,
			this.$('#loaded-properties-status'));
		this.updateStatusIndicator(
			apiConstants.currencyPrices(config.league),
			this.$('#loaded-currencies-status'));
		this.updateStatusIndicator(
			apiConstants.items,
			this.$('#loaded-items-status'));
	}

	addInputSet(name, unifiedQueryParams) {
		this.inputSets.push({
			name,
			unifiedQueryParams,
			tradeQueries: [],
		});
		this.addInputSetEl();
		this.setInputSetIndex(this.inputSets.length - 1);
		this.store();
	}

	setInputSetIndex(index) {
		let indexSetEls = [...this.$('#input-set-list').children];
		this.inputSetIndex = index;
		indexSetEls.forEach(indexSetEl => indexSetEl.classList.remove('selected'));
		indexSetEls[this.inputSetIndex].classList.add('selected');

		let unifiedQueryParams = UnifiedQueryParams.fromStorageQueryParams(
			this.inputSets[this.inputSetIndex].unifiedQueryParams, this.sharedWeightEntries);
		this.$('#input-trade-params').setUnifiedQueryParams(unifiedQueryParams, true);

		this.tradeQueryQueue.setActiveTradeQueries(this.inputSets[this.inputSetIndex].tradeQueries);
		this.emit('add-items', {clear: true, items: this.tradeQueryQueue.activeTradeQueriesItems});
	}

	inputSetIndexFromEl(inputSetEl) {
		let indexSetEls = [...this.$('#input-set-list').children];
		return indexSetEls.indexOf(inputSetEl);
	}

	inputSetFromEl(inputSetEl) {
		let index = this.inputSetIndexFromEl(inputSetEl);
		return this.inputSets[index];
	}

	addInputSetEl() {
		let inputSetEl = document.createElement('x-input-set');
		inputSetEl.slot = 'list';
		inputSetEl.name = Inputs.inputSetName(this.inputSets[this.inputSets.length - 1]);
		this.$('#input-set-list').appendChild(inputSetEl);
		inputSetEl.addEventListener('click', e => {
			let index = this.inputSetIndexFromEl(inputSetEl);
			if (index !== this.inputSetIndex)
				this.setInputSetIndex(index);
		});
		inputSetEl.addEventListener('name-change', () => {
			this.inputSetFromEl(inputSetEl).name = inputSetEl.name;
			this.store();
		});
		inputSetEl.addEventListener('remove', () => {
			let index = this.inputSetIndexFromEl(inputSetEl);
			this.inputSets[index].tradeQueries.forEach(tradeQuery => tradeQuery.stop());
			if (this.inputSetIndex >= index && this.inputSetIndex)
				this.inputSetIndex--;
			this.inputSets.splice(index, 1);
			inputSetEl.remove();
			if (!this.inputSets.length) {
				this.inputSets.push({name: null, tradeQueries: []});
				this.addInputSetEl();
				this.setInputSetIndex(0);
			} else
				this.setInputSetIndex(this.inputSetIndex);
			this.store();
		});
		return inputSetEl;
	}

	store() {
		configForRenderer.config = {
			version2: this.isVersion2,
			league: this.$('#league-input').value,
			sessionId: this.$('#session-id-input').value,
		};
		localStorage.setItem('input-set-index', this.inputSetIndex);
		localStorage.setItem('input-sets', JSON.stringify(this.inputSets.map(inputSet => ({
			...inputSet,
			tradeQueries: [],
		}))));
		localStorage.setItem('shared-weight-entries', JSON.stringify(this.sharedWeightEntries));
	}

	// marks whichever was used for the search, the session id or the log in
	setSessionIdRejected(message) {
		let sessionIdInput = this.$('#session-id-input');
		let logInButton = this.$('#trade-site-log-in-button');
		let used = sessionIdInput.value ? sessionIdInput : logInButton;
		[sessionIdInput, logInButton].forEach(el => {
			el.defaultTitle ||= el.title;
			let rejected = !!message && el === used;
			el.classList.toggle('invalid', rejected);
			el.title = rejected ?
				`The trade site did not accept this ${el === sessionIdInput ? 'session id' : 'search'} as logged in. It said:\n${message}\n\n${el.defaultTitle}` :
				el.defaultTitle;
		});
		if (message)
			logInButton.classList.remove('valid');
	}

	async onSubmit(all) {
		this.setSessionIdRejected('');
		if (all) {
			googleAnalyticsForRenderer.emit('SearchAll');
			for (let i in this.inputSets)
				await this.queueTradeQuery(i);
		} else {
			googleAnalyticsForRenderer.emit('Search');
			await this.queueTradeQuery(this.inputSetIndex);
		}
		this.tradeQueryQueue.setActiveTradeQueries(this.inputSets[this.inputSetIndex].tradeQueries);
		this.emit('add-items', {clear: true, items: []});
	}

	async queueTradeQuery(i) {
		this.inputSets[i].tradeQueries.forEach(tradeQuery => tradeQuery.stop());
		this.inputSets[i].tradeQueries = [];
		let tradeQueries = await this.finalizeTradeQuery(i);
		this.tradeQueryQueue.addQueries(tradeQueries);
		this.inputSets[i].tradeQueries = tradeQueries;
	}

	async finalizeTradeQuery(index = this.inputSetIndex) {
		let version2 = this.isVersion2;
		let league = this.$('#league-input').value;
		let sessionId = this.$('#session-id-input').value;

		let manual6LinkCheapestOption = [];
		if (!version2) {
			let currencyPrices = await apiConstants.currencyPrices(league);
			let manual6LinkOptions = [
				['fuse6LinkBenchCraft', currencyPrices.fuse6LinkBenchCraft || Infinity],
				['theBlackMorrigan6LinkBeastCraft', currencyPrices.theBlackMorrigan6LinkBeastCraft || Infinity],
			];
			manual6LinkCheapestOption = manual6LinkOptions[minIndex(manual6LinkOptions.map(v => v[1]))];
		}

		return UnifiedQueryParams
			.fromStorageQueryParams(this.inputSets[index].unifiedQueryParams, this.sharedWeightEntries)
			.toTradeQueryData(...manual6LinkCheapestOption)
			.map(data => new TradeQuery(data, version2, league, sessionId, data.affixValueShift, data.priceShifts));
	}

	static inputSetName(inputSet) {
		return inputSet.name || inputSet.unifiedQueryParams?.typeText || '';
	}
});
