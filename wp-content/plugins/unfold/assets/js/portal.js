/**
 * Student portal: chunked ZIP upload and the project workspace
 * (extraction status → review form → submit → instructor decision).
 */
( function () {
	'use strict';

	function formatExtractProgress( state, job ) {
		var stages = [
			{ id: 'downloading', label: 'Download archive' },
			{ id: 'scanning', label: 'Scan PDF, CSVs & code' },
			{ id: 'ai', label: 'AI reads report & files' },
			{ id: 'saving', label: 'Validate & attach files' },
		];
		var prog = ( job && job.progress && typeof job.progress === 'object' ) ? job.progress : null;
		var stage = prog && prog.stage ? String( prog.stage ) : ( state === 'queued' ? 'queued' : 'downloading' );
		var activeIdx = stages.findIndex( function ( st ) { return st.id === stage; } );
		if ( activeIdx === -1 && state === 'extracting' ) activeIdx = 0;
		var pct = prog && typeof prog.pct === 'number' ? Math.max( 0, Math.min( 100, Math.round( prog.pct ) ) ) : ( state === 'queued' ? 5 : 10 );
		var title = prog && prog.label ? String( prog.label ) : ( state === 'queued' ? 'Waiting for the AI to start…' : 'Reading your report and files…' );
		var bits = [];
		if ( prog && prog.detail ) bits.push( String( prog.detail ) );
		if ( prog && prog.chars > 0 ) bits.push( prog.chars.toLocaleString() + ' chars received' );
		return {
			pct: pct,
			title: title,
			detail: bits.join( ' · ' ),
			milestones: stages.map( function ( st, idx ) {
				return {
					id: st.id,
					label: st.label,
					status: activeIdx > idx ? 'done' : ( activeIdx === idx ? 'active' : 'pending' ),
				};
			} ),
		};
	}
	function esc( s ) { return String( s == null ? '' : s ).replace( /[&<>"']/g, function ( c ) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ]; } ); }
	var STEPS = [ [ 'upload', 'Upload' ], [ 'read', 'AI reads your files' ], [ 'review', 'You review' ], [ 'submit', 'Instructor review' ], [ 'live', 'Published' ] ];
	var DIRECT_STEPS = [ [ 'upload', 'Upload' ], [ 'read', 'AI reads your files' ], [ 'review', 'You review' ], [ 'live', 'Published' ] ];
	var STEP_OF = { queued: 1, extracting: 1, failed: 1, review: 2, changes: 2, submitted: 3, approved: 4 };

	function stepper( state, directPublish ) {
		var steps = directPublish ? DIRECT_STEPS : STEPS;
		var cur = directPublish && state === 'approved' ? 3 : STEP_OF[ state ];
		return '<ol class="uf-steps">' + steps.map( function ( s, i ) {
			var cls = i < cur ? 'is-done' : i === cur ? 'is-current' + ( state === 'failed' || state === 'changes' ? ' is-alert' : '' ) : '';
			return '<li class="' + cls + '"' + ( i === cur ? ' aria-current="step"' : '' ) + '><span class="uf-step-dot">' + ( i < cur ? '✓' : i + 1 ) + '</span><span>' + esc( s[ 1 ] ) + '</span></li>';
		} ).join( '' ) + '</ol>';
	}
	function buildChatPrefillUrl( id, baseUrl, promptText ) {
		var clean = String( baseUrl || '' ).trim();
		var defaults = {
			chatgpt: 'https://chatgpt.com/',
			claude: 'https://claude.ai/new',
			perplexity: 'https://www.perplexity.ai/search/new',
			grok: 'https://grok.com/',
			gemini: 'https://gemini.google.com/app',
		};
		if ( ! clean ) clean = defaults[ id ] || defaults.chatgpt;
		if ( id === 'gemini' || clean.indexOf( 'gemini.google.com' ) !== -1 ) {
			return { url: clean, prefilled: false };
		}
		if ( id === 'claude' && /^https:\/\/claude\.ai\/?$/i.test( clean ) ) {
			clean = 'https://claude.ai/new';
		}
		var sep = clean.indexOf( '?' ) === -1 ? '?q=' : '&q=';
		var full = clean + sep + encodeURIComponent( String( promptText || '' ) );
		if ( full.length > 7500 ) {
			return { url: clean, prefilled: false };
		}
		return { url: full, prefilled: true };
	}

	window.UnfoldPortalHelpers = { formatExtractProgress: formatExtractProgress, stepper: stepper, buildChatPrefillUrl: buildChatPrefillUrl };

	var C = window.UNFOLD_PORTAL;

	function api( method, path, body, raw ) {
		var opts = { method: method, credentials: 'same-origin', headers: { 'X-WP-Nonce': C.nonce } };
		if ( raw ) { opts.body = body; opts.headers[ 'Content-Type' ] = 'application/octet-stream'; }
		else if ( body !== undefined ) { opts.body = JSON.stringify( body ); opts.headers[ 'Content-Type' ] = 'application/json'; }
		return fetch( C.rest + path, opts ).then( function ( r ) {
			return r.text().then( function ( t ) {
				var j = null;
				try { j = t ? JSON.parse( t ) : null; } catch {}
				if ( ! r.ok ) { var err = new Error( ( j && j.message ) || ( 'Request failed (' + r.status + ')' ) ); err.data = j; throw err; }
				return j;
			} );
		} );
	}
	function h( html ) { var d = document.createElement( 'div' ); d.innerHTML = html; return d.firstElementChild; }
	function mb( n ) { return ( n / 1048576 ).toFixed( n > 104857600 ? 0 : 1 ) + ' MB'; }

	function mountAi( host, opts ) {
		if ( ! host ) return null;
		opts = opts || {};
		var portalCfg = opts.portal || ( typeof C !== 'undefined' ? C : {} );
		var aiCfg = opts.ai || portalCfg.ai || { presets: [], user: {}, defaults: {}, models: {} };
		var doApi = opts.api || api;
		var presets = aiCfg.presets || [], u = aiCfg.user || {}, defs = aiCfg.defaults || {}, curated = aiCfg.models || {};
		var activeVal = 'byok';
		if ( u.mode === 'preset' && presets.some( function ( p ) { return p.id === u.preset_id; } ) ) activeVal = 'preset:' + u.preset_id;

		var FREE_API_PROFILES = [
			{ id: 'gemini', label: 'Gemini (Free)', provider: 'gemini', base_url: '', keyUrl: 'https://aistudio.google.com/apikey', keyLabel: 'Get Free Gemini API Key ↗', models: [ 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-3.1-pro-preview', 'gemini-3.1-pro', 'gemini-3.1-flash', 'gemini-3.1-flash-lite-preview', 'gemini-3.1-flash-lite' ] },
			{ id: 'groq', label: 'Groq (Free)', provider: 'openai_compat', base_url: 'https://api.groq.com/openai/v1', keyUrl: 'https://console.groq.com/keys', keyLabel: 'Get Free Groq API Key ↗', models: [ 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant' ] },
			{ id: 'openrouter', label: 'OpenRouter (Free)', provider: 'openai_compat', base_url: 'https://openrouter.ai/api/v1', keyUrl: 'https://openrouter.ai/keys', keyLabel: 'Get Free OpenRouter Key ↗', models: [ 'openrouter/free', 'meta-llama/llama-3.3-70b-instruct:free', 'qwen/qwen3-235b-a22b:free', 'google/gemma-4-27b-it:free' ] },
			{ id: 'cerebras', label: 'Cerebras (Free)', provider: 'openai_compat', base_url: 'https://api.cerebras.ai/v1', keyUrl: 'https://cloud.cerebras.ai/', keyLabel: 'Get Free Cerebras Key ↗', models: [ 'llama-3.3-70b', 'qwen-3-32b' ] },
			{ id: 'mistral', label: 'Mistral (Free)', provider: 'openai_compat', base_url: 'https://api.mistral.ai/v1', keyUrl: 'https://console.mistral.ai/api-keys', keyLabel: 'Get Free Mistral Key ↗', models: [ 'mistral-small-latest', 'codestral-latest' ] },
		];
		var PAID_API_PROFILES = [
			{ id: 'openai', label: 'OpenAI (Paid)', provider: 'openai_compat', base_url: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys', keyLabel: 'Get OpenAI API Key ↗', models: [ 'gpt-4.1', 'gpt-4.1-mini', 'gpt-5', 'gpt-5-mini' ] },
			{ id: 'anthropic', label: 'Claude (Paid)', provider: 'anthropic', base_url: '', keyUrl: 'https://console.anthropic.com/settings/keys', keyLabel: 'Get Anthropic API Key ↗', models: [ 'claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5' ] },
			{ id: 'gemini_paid', label: 'Gemini (Paid)', provider: 'gemini', base_url: '', keyUrl: 'https://aistudio.google.com/apikey', keyLabel: 'Get Gemini API Key ↗', models: [ 'gemini-4-hydrogen', 'gemini-3.1-pro', 'gemini-3.1-pro-preview' ] },
		];
		function resolveKeyTarget( provider, rawUrl, preferredId ) {
			if ( preferredId ) {
				var hit = FREE_API_PROFILES.concat( PAID_API_PROFILES ).find( function ( x ) { return x.id === preferredId && x.provider === provider; } );
				if ( hit ) return hit;
			}
			if ( provider === 'gemini' ) return FREE_API_PROFILES[ 0 ];
			if ( provider === 'anthropic' ) return PAID_API_PROFILES[ 1 ];
			if ( provider === 'ollama' ) return { id: 'ollama', provider: 'ollama', keyUrl: 'https://ollama.com/download', keyLabel: 'Install Ollama (Free Local) ↗' };
			var low = String( rawUrl || '' ).toLowerCase();
			if ( low.indexOf( 'openrouter.ai' ) !== -1 ) return FREE_API_PROFILES[ 2 ];
			if ( low.indexOf( 'cerebras.ai' ) !== -1 ) return FREE_API_PROFILES[ 3 ];
			if ( low.indexOf( 'mistral.ai' ) !== -1 ) return FREE_API_PROFILES[ 4 ];
			if ( low.indexOf( 'api.openai.com' ) !== -1 ) return PAID_API_PROFILES[ 0 ];
			return FREE_API_PROFILES[ 1 ];
		}

		var radios = presets.length ? presets.map( function ( p ) {
			return '<label class="uf-ai-opt"><input type="radio" name="uf_ai_mode" value="' + esc( 'preset:' + p.id ) + '"' + ( activeVal === 'preset:' + p.id ? ' checked' : '' ) + '>'
				+ '<span><strong>' + esc( p.label ) + '</strong><small>' + esc( p.provider + ' · ' + p.model ) + '</small></span></label>';
		} ).join( '' )
		+ '<label class="uf-ai-opt"><input type="radio" name="uf_ai_mode" value="byok"' + ( activeVal === 'byok' ? ' checked' : '' ) + '>'
			+ '<span><strong>Free or Paid API Key</strong><small>Pick a Free or Paid cloud API (Gemini, Groq, OpenRouter, OpenAI, Claude) and paste your key below.</small></span></label>' : '';

		var prov = u.provider || 'gemini';
		var initModel = u.model || defs[ prov ] || '';
		var initTarget = resolveKeyTarget( prov, u.base_url || '', '' );
		var selectedProfileId = initTarget.id;
		var keyInputId = 'uf-ai-key-' + Math.random().toString( 36 ).slice( 2, 8 );
		host.innerHTML = '<p class="uf-ai-title">AI Model &amp; API Key (Free or Paid)</p>'
			+ '<div class="uf-ai-modes"' + ( presets.length ? '' : ' hidden' ) + '>' + radios + '</div>'
			+ '<div class="uf-ai-byok" data-uf-ai-byok' + ( activeVal === 'byok' ? '' : ' hidden' ) + '>'
			+ '<div class="uf-free-apis" role="group" aria-label="Free API quick-pick">'
				+ '<span class="uf-free-apis-lbl">Free APIs:</span>'
				+ FREE_API_PROFILES.map( function ( fp ) {
					return '<button type="button" class="uf-free-chip' + ( fp.id === initTarget.id ? ' is-active' : '' ) + '" aria-pressed="' + ( fp.id === initTarget.id ? 'true' : 'false' ) + '" data-uf-free-api="' + esc( fp.id ) + '">' + esc( fp.label ) + '</button>';
				} ).join( '' )
			+ '</div>'
			+ '<details class="uf-ai-paid-wrap">'
				+ '<summary>Or choose a Paid API (OpenAI, Claude, Gemini Paid)</summary>'
				+ '<div class="uf-free-apis uf-paid-apis" role="group" aria-label="Paid API quick-pick">'
					+ '<span class="uf-free-apis-lbl">Paid APIs:</span>'
					+ PAID_API_PROFILES.map( function ( pp ) {
						return '<button type="button" class="uf-free-chip uf-paid-chip' + ( pp.id === initTarget.id ? ' is-active' : '' ) + '" aria-pressed="' + ( pp.id === initTarget.id ? 'true' : 'false' ) + '" data-uf-paid-api="' + esc( pp.id ) + '">' + esc( pp.label ) + '</button>';
					} ).join( '' )
				+ '</div>'
			+ '</details>'
			+ '<div class="uf-field">'
			+ '<div class="uf-key-head"><label for="' + keyInputId + '"><span>1. API Key <small>(paste your key to auto-detect provider &amp; models)</small></span></label>'
			+ '<a class="uf-api-key-btn" data-uf-api-key-link href="' + esc( initTarget.keyUrl ) + '" target="_blank" rel="noopener noreferrer">' + esc( initTarget.keyLabel ) + '</a></div>'
			+ '<input id="' + keyInputId + '" type="password" autocomplete="new-password" data-uf-ai-key placeholder="' + esc( u.has_key ? 'Saved (…' + ( u.key_hint || '****' ) + ') — leave blank to keep' : 'Paste your Gemini (AIza…), Groq (gsk_…), OpenRouter (sk-or-…) or provider key' ) + '" value="">'
			+ '<span class="uf-ai-status" data-uf-ai-status' + ( u.has_key ? '' : ' hidden' ) + '>Saved on your account (…' + esc( u.key_hint || '****' ) + ')</span></div>'
			+ '<details class="uf-gemini-guide" data-uf-gemini-guide' + ( prov === 'gemini' ? '' : ' hidden' ) + '>'
				+ '<summary>How to get a free Google Gemini API key (3 quick steps)</summary>'
				+ '<ol class="uf-gemini-steps">'
					+ '<li><span class="uf-gemini-num">1</span><span>Click <strong>Get Free Gemini API Key ↗</strong> above and sign in with Google.</span></li>'
					+ '<li><span class="uf-gemini-num">2</span><span>Click <strong>Create API key</strong>, copy your <code>AIza…</code> key, and paste it above.</span></li>'
					+ '<li><span class="uf-gemini-num">3</span><span>Upload your report below (or adjust models under Advanced settings).</span></li>'
				+ '</ol>'
			+ '</details>'
			+ '<details class="uf-gemini-guide" data-uf-groq-guide' + ( prov === 'openai_compat' && initTarget.id === 'groq' ? '' : ' hidden' ) + '>'
				+ '<summary>How to get a free Groq API key (3 quick steps)</summary>'
				+ '<ol class="uf-gemini-steps">'
					+ '<li><span class="uf-gemini-num">1</span><span>Click <strong>Get Free Groq API Key ↗</strong> above and sign in (free, no card).</span></li>'
					+ '<li><span class="uf-gemini-num">2</span><span>Click <strong>Create API Key</strong>, copy your <code>gsk_…</code> key, and paste it above.</span></li>'
					+ '<li><span class="uf-gemini-num">3</span><span>Upload your report below — Groq finishes in seconds.</span></li>'
				+ '</ol>'
			+ '</details>'
			+ '<details class="uf-ai-adv"' + ( prov === 'ollama' ? ' open' : '' ) + '>'
				+ '<summary>2. Advanced provider &amp; model settings</summary>'
				+ '<div class="uf-ai-adv-body">'
					+ '<div class="uf-field-row">'
					+ '<label class="uf-field"><span>Provider</span><select data-uf-ai-provider>'
						+ '<option value="gemini"' + ( prov === 'gemini' ? ' selected' : '' ) + '>Google Gemini (Free / Paid)</option>'
						+ '<option value="openai_compat"' + ( prov === 'openai_compat' ? ' selected' : '' ) + '>OpenAI / OpenAI-Compatible (OpenAI, Groq, OpenRouter, Cerebras, Mistral)</option>'
						+ '<option value="anthropic"' + ( prov === 'anthropic' ? ' selected' : '' ) + '>Anthropic (Claude)</option>'
						+ '<option value="ollama"' + ( prov === 'ollama' ? ' selected' : '' ) + '>Ollama (Local Server)</option>'
					+ '</select></label>'
					+ '<label class="uf-field"><span>Model</span><select data-uf-ai-model-select></select>'
					+ '<input type="text" data-uf-ai-model-custom aria-label="Custom model ID" placeholder="Enter custom model ID" value="" hidden></label>'
					+ '</div>'
					+ '<label class="uf-field" data-uf-ai-url-row' + ( prov === 'openai_compat' || prov === 'ollama' ? '' : ' hidden' ) + '><span>Base URL</span><input type="url" data-uf-ai-url placeholder="https://api.groq.com/openai/v1" value="' + esc( u.base_url || '' ) + '"></label>'
					+ '<p class="uf-ai-img-note" data-uf-ai-img-note></p>'
					+ '<div class="uf-actions">'
					+ '<button type="button" class="uf-btn uf-btn--ghost" data-uf-ai-refresh>Refresh models</button>'
					+ '<button type="button" class="uf-btn uf-btn--ghost" data-uf-ai-clear' + ( u.has_key ? '' : ' hidden' ) + '>Clear saved key</button>'
					+ '</div>'
				+ '</div>'
			+ '</details>'
			+ '<div class="uf-actions">'
			+ '<button type="button" class="uf-btn" data-uf-ai-save>Save AI settings</button>'
			+ '</div>'
			+ '<p class="uf-ai-msg" data-uf-ai-msg aria-live="polite"></p>'
			+ '</div>';

		var byokBox = host.querySelector( '[data-uf-ai-byok]' ),
			geminiGuide = host.querySelector( '[data-uf-gemini-guide]' ),
			groqGuide = host.querySelector( '[data-uf-groq-guide]' ),
			keyLinkEl = host.querySelector( '[data-uf-api-key-link]' ),
			imgNote = host.querySelector( '[data-uf-ai-img-note]' ),
			provEl = host.querySelector( '[data-uf-ai-provider]' ),
			modelSel = host.querySelector( '[data-uf-ai-model-select]' ),
			modelCustom = host.querySelector( '[data-uf-ai-model-custom]' ),
			urlRow = host.querySelector( '[data-uf-ai-url-row]' ),
			urlEl = host.querySelector( '[data-uf-ai-url]' ),
			keyEl = host.querySelector( '[data-uf-ai-key]' ),
			statusEl = host.querySelector( '[data-uf-ai-status]' ),
			clearBtn = host.querySelector( '[data-uf-ai-clear]' ),
			msgEl = host.querySelector( '[data-uf-ai-msg]' );
		var fetchT = null, fetchSeq = 0;

		function populateModels( list, desired, strictLive ) {
			var items = ( list && list.length ) ? list.slice() : ( curated[ provEl.value ] || [] ).slice();
			if ( desired && items.indexOf( desired ) === -1 && desired !== '__custom__' ) {
				if ( strictLive && items.length ) desired = items[ 0 ];
				else items.unshift( desired );
			}
			modelSel.innerHTML = items.map( function ( m ) {
				return '<option value="' + esc( m ) + '">' + esc( m ) + '</option>';
			} ).join( '' ) + '<option value="__custom__">Other (custom model)…</option>';
			if ( desired && items.indexOf( desired ) !== -1 ) {
				modelSel.value = desired;
				modelCustom.hidden = true;
			} else if ( desired ) {
				modelSel.value = '__custom__';
				modelCustom.value = desired;
				modelCustom.hidden = false;
			} else if ( items.length ) {
				modelSel.value = items[ 0 ];
				modelCustom.hidden = true;
			}
		}

		function currentModel() {
			return modelSel.value === '__custom__' ? modelCustom.value.trim() : modelSel.value;
		}

		function syncProviderUI( nextProv, preferredId ) {
			if ( preferredId !== undefined ) selectedProfileId = preferredId;
			if ( geminiGuide ) geminiGuide.hidden = nextProv !== 'gemini';
			urlRow.hidden = nextProv !== 'openai_compat' && nextProv !== 'ollama';
			if ( nextProv === 'openai_compat' && ( ! urlEl.value.trim() || urlEl.value.indexOf( '11434' ) !== -1 ) ) urlEl.value = 'https://api.groq.com/openai/v1';
			if ( nextProv === 'ollama' && ( ! urlEl.value.trim() || urlEl.value.indexOf( '11434' ) === -1 ) ) urlEl.value = 'http://127.0.0.1:11434';
			var tgt = resolveKeyTarget( nextProv, urlEl.value, selectedProfileId );
			selectedProfileId = tgt.id;
			if ( groqGuide ) groqGuide.hidden = ! ( nextProv === 'openai_compat' && tgt.id === 'groq' );
			if ( imgNote ) {
				imgNote.textContent = nextProv === 'gemini'
					? 'Cover illustrations are generated automatically with Gemini 3.1 Image.'
					: ( nextProv === 'ollama'
						? 'Local Ollama stays offline by default during report extraction.'
						: 'Cover illustrations use GPT-Image (OpenAI) or free FLUX / GPT-Image fallback.' );
			}
			if ( keyLinkEl ) {
				keyLinkEl.href = tgt.keyUrl;
				keyLinkEl.textContent = tgt.keyLabel;
			}
			( host.querySelectorAll ? host.querySelectorAll( '[data-uf-free-api], [data-uf-paid-api]' ) : [] ).forEach( function ( chip ) {
				var cid = chip.getAttribute( 'data-uf-free-api' ) || chip.getAttribute( 'data-uf-paid-api' );
				var active = cid === tgt.id;
				if ( chip.classList ) chip.classList.toggle( 'is-active', active );
				if ( chip.setAttribute ) chip.setAttribute( 'aria-pressed', active ? 'true' : 'false' );
			} );
		}

		function detectFromKey( rawKey ) {
			var k = rawKey.trim();
			if ( ! k ) return null;
			if ( k.indexOf( 'AIza' ) === 0 ) return { provider: 'gemini', label: 'Google Gemini', base_url: '', model: defs.gemini || 'gemini-4-hydrogen' };
			if ( k.indexOf( 'gsk_' ) === 0 ) return { provider: 'openai_compat', label: 'Groq', base_url: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' };
			if ( k.indexOf( 'sk-or-' ) === 0 ) return { provider: 'openai_compat', label: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', model: 'openrouter/free' };
			if ( k.indexOf( 'csk-' ) === 0 ) return { provider: 'openai_compat', label: 'Cerebras', base_url: 'https://api.cerebras.ai/v1', model: 'llama-3.3-70b' };
			if ( k.indexOf( 'sk-ant-' ) === 0 ) return { provider: 'anthropic', label: 'Anthropic', base_url: '', model: 'claude-sonnet-4-6' };
			if ( k.indexOf( 'sk-' ) === 0 && k.length >= 20 ) return { provider: 'openai_compat', label: 'OpenAI', base_url: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' };
			return null;
		}

		function loadAvailableModels( preferred, detectedLabel ) {
			var seq = ++fetchSeq, reqProv = provEl.value;
			msgEl.textContent = detectedLabel ? ( 'Detected ' + detectedLabel + ' key — loading available models…' ) : 'Loading models…';
			doApi( 'POST', '/me/ai/models', {
				provider: reqProv,
				base_url: urlEl.value.trim(),
				api_key: keyEl.value.trim(),
			} ).then( function ( res ) {
				if ( seq !== fetchSeq || provEl.value !== reqProv ) return;
				var models = ( res && res.models ) || [];
				populateModels( models, preferred || ( models[ 0 ] || '' ), Boolean( res && res.live ) );
				if ( res && res.live ) {
					msgEl.textContent = ( detectedLabel ? 'Detected ' + detectedLabel + ' · ' : '' ) + 'Loaded ' + models.length + ' live models from your key.';
				} else if ( detectedLabel ) {
					msgEl.textContent = 'Detected ' + detectedLabel + ' (using default model list).';
				} else {
					msgEl.textContent = ( res && res.error ) ? ( 'Using default models (' + res.error + ').' ) : '';
				}
			} ).catch( function () {
				if ( seq !== fetchSeq || provEl.value !== reqProv ) return;
				populateModels( curated[ reqProv ] || [], preferred );
				msgEl.textContent = detectedLabel ? ( 'Detected ' + detectedLabel + '.' ) : '';
			} );
		}

		populateModels( curated[ prov ] || [], initModel );
		syncProviderUI( prov );

		function selected() {
			if ( ! presets.length ) return 'byok';
			var r = host.querySelector( 'input[name="uf_ai_mode"]:checked' );
			return r ? r.value : 'byok';
		}

		function payload( includeKey ) {
			var val = selected();
			var mode = val.indexOf( 'preset:' ) === 0 ? 'preset' : 'byok';
			var out = {
				mode: mode,
				preset_id: val.indexOf( 'preset:' ) === 0 ? val.slice( 7 ) : '',
				provider: provEl.value,
				model: currentModel(),
				base_url: urlEl.value.trim(),
			};
			if ( includeKey !== false && keyEl.value.trim() ) out.api_key = keyEl.value.trim();
			return out;
		}

		function applyUserState( next ) {
			aiCfg.user = next;
			keyEl.value = '';
			keyEl.placeholder = next.has_key ? 'Saved (…' + ( next.key_hint || '****' ) + ') — leave blank to keep' : 'Paste your Gemini key (AIza…) or provider key';
			statusEl.hidden = ! next.has_key;
			statusEl.textContent = next.has_key ? 'Saved on your account (…' + ( next.key_hint || '****' ) + ')' : '';
			clearBtn.hidden = ! next.has_key;
		}

		host.querySelectorAll( 'input[name="uf_ai_mode"]' ).forEach( function ( r ) {
			r.addEventListener( 'change', function () {
				var v = selected();
				byokBox.hidden = v !== 'byok';
				msgEl.textContent = 'Saving…';
				doApi( 'PUT', '/me/ai', payload( false ) ).then( function ( next ) {
					applyUserState( next );
					msgEl.textContent = 'AI mode updated.';
				} ).catch( function ( e ) { msgEl.textContent = e.message; } );
			} );
		} );

		provEl.addEventListener( 'change', function () {
			var next = provEl.value;
			syncProviderUI( next, '' );
			populateModels( curated[ next ] || [], defs[ next ] || '' );
			if ( keyEl.value.trim() || ( aiCfg.user && aiCfg.user.has_key && aiCfg.user.provider === next ) || next === 'ollama' ) loadAvailableModels( defs[ next ] || '', '' );
		} );

		if ( urlEl ) {
			urlEl.addEventListener( 'input', function () {
				syncProviderUI( provEl.value, '' );
			} );
		}

		function applyApiProfile( prof ) {
			if ( ! prof ) return;
			provEl.value = prof.provider;
			urlEl.value = prof.base_url;
			syncProviderUI( prof.provider, prof.id );
			populateModels( prof.models, prof.models[ 0 ] );
			if ( keyLinkEl ) {
				keyLinkEl.href = prof.keyUrl;
				keyLinkEl.textContent = prof.keyLabel;
			}
			msgEl.textContent = prof.label + ' selected — click "' + prof.keyLabel + '" to grab a key.';
		}

		( host.querySelectorAll ? host.querySelectorAll( '[data-uf-free-api]' ) : [] ).forEach( function ( chip ) {
			chip.addEventListener( 'click', function () {
				var id = chip.getAttribute( 'data-uf-free-api' );
				applyApiProfile( FREE_API_PROFILES.find( function ( x ) { return x.id === id; } ) );
			} );
		} );

		( host.querySelectorAll ? host.querySelectorAll( '[data-uf-paid-api]' ) : [] ).forEach( function ( chip ) {
			chip.addEventListener( 'click', function () {
				var id = chip.getAttribute( 'data-uf-paid-api' );
				applyApiProfile( PAID_API_PROFILES.find( function ( x ) { return x.id === id; } ) );
			} );
		} );

		modelSel.addEventListener( 'change', function () {
			modelCustom.hidden = modelSel.value !== '__custom__';
			if ( ! modelCustom.hidden ) modelCustom.focus();
		} );

		keyEl.addEventListener( 'input', function () {
			clearTimeout( fetchT );
			var det = detectFromKey( keyEl.value );
			if ( det ) {
				provEl.value = det.provider;
				if ( det.base_url ) urlEl.value = det.base_url;
				syncProviderUI( det.provider );
				populateModels( curated[ det.provider ] || [], det.model );
			}
			var raw = keyEl.value.trim();
			if ( raw.length >= 16 ) {
				fetchT = setTimeout( function () {
					loadAvailableModels( det ? det.model : currentModel(), det ? det.label : '' );
				}, 350 );
			}
		} );

		host.querySelector( '[data-uf-ai-refresh]' ).addEventListener( 'click', function () {
			loadAvailableModels( currentModel(), '' );
		} );

		host.querySelector( '[data-uf-ai-save]' ).addEventListener( 'click', function () {
			msgEl.textContent = 'Saving…';
			doApi( 'PUT', '/me/ai', payload( true ) ).then( function ( next ) {
				applyUserState( next );
				msgEl.textContent = 'Saved to your account.';
			} ).catch( function ( e ) { msgEl.textContent = e.message; } );
		} );

		clearBtn.addEventListener( 'click', function () {
			var existing = host.querySelector( '.uf-clear-confirm' );
			if ( existing ) existing.remove();
			var cbox = h( '<div class="uf-confirm uf-clear-confirm" role="alertdialog" aria-modal="true"><p>Remove your saved API key from this account?</p><p class="uf-actions"><button type="button" class="uf-btn uf-btn--small" data-yes>Remove key</button> <button type="button" class="uf-btn uf-btn--small uf-btn--ghost" data-no>Cancel</button></p></div>' );
			clearBtn.parentNode.parentNode.appendChild( cbox );
			cbox.querySelector( '[data-yes]' ).focus();
			cbox.querySelector( '[data-no]' ).addEventListener( 'click', function () { cbox.remove(); clearBtn.focus(); } );
			cbox.querySelector( '[data-yes]' ).addEventListener( 'click', function () {
				cbox.remove();
				var body = payload( false );
				body.clear_key = true;
				msgEl.textContent = 'Clearing…';
				doApi( 'PUT', '/me/ai', body ).then( function ( next ) {
					applyUserState( next );
					msgEl.textContent = 'Saved API key removed.';
				} ).catch( function ( e ) { msgEl.textContent = e.message; } );
			} );
		} );

		return {
			payload: function () { return payload( true ); },
			hasCredentials: function () {
				var p = payload( false );
				if ( p.mode === 'preset' || p.provider === 'ollama' ) return true;
				return !! ( keyEl.value.trim() || ( aiCfg.user && aiCfg.user.has_key && aiCfg.user.provider === p.provider ) );
			},
			focusKey: function () { keyEl.focus(); },
			setError: function ( text ) { msgEl.textContent = text || ''; },
		};
	}
	window.UnfoldPortalHelpers.mountAi = mountAi;
	if ( ! C ) return;

	/* ------------------------------------------------------------------
	 * Upload (dashboard and "replace files")
	 * ---------------------------------------------------------------- */
	function upload( file, projectId, ui, getAi, skipExtract ) {
		if ( ! /\.(pdf|docx|zip)$/i.test( file.name ) ) return Promise.reject( new Error( 'Choose a .pdf, .docx, or .zip file.' ) );
		if ( file.size > C.maxZip ) return Promise.reject( new Error( 'The file must be smaller than 1 GB.' ) );
		ui.start( file );
		return api( 'POST', '/uploads', { name: file.name, size: file.size, project: projectId || 0 } ).then( function ( s ) {
			var offset = 0, size = s.chunk_bytes, t0 = Date.now();
			function next() {
				if ( offset >= file.size ) {
					var doneBody = { project: projectId || 0, skip_extract: !! skipExtract };
					if ( ! skipExtract && getAi ) { var aiVal = getAi(); if ( aiVal ) doneBody.ai = aiVal; }
					return api( 'POST', '/uploads/' + s.upload_id + '/complete', doneBody );
				}
				var blob = file.slice( offset, Math.min( file.size, offset + size ) );
				return api( 'PUT', '/uploads/' + s.upload_id + '?offset=' + offset, blob, true ).then( function ( r ) {
					if ( ! r || typeof r.received !== 'number' || r.received <= offset ) {
						throw new Error( 'Upload stalled.' );
					}
					offset = r.received;
					var secs = ( Date.now() - t0 ) / 1000, rate = offset / Math.max( secs, 0.1 );
					ui.progress( offset / file.size, mb( offset ) + ' of ' + mb( file.size ) + ( offset < file.size ? ' · about ' + Math.ceil( ( file.size - offset ) / rate ) + ' s left' : ' · checking the archive…' ) );
					return next();
				} );
			}
			return next();
		} );
	}

	function bindDrop( zone, onFile ) {
		var input = zone.querySelector( 'input[type=file]' );
		input.addEventListener( 'change', function () {
			if ( input.files[ 0 ] ) {
				var f = input.files[ 0 ];
				input.value = '';
				onFile( f );
			}
		} );
		[ 'dragenter', 'dragover' ].forEach( function ( ev ) { zone.addEventListener( ev, function ( e ) { e.preventDefault(); zone.classList.add( 'is-over' ); } ); } );
		[ 'dragleave', 'drop' ].forEach( function ( ev ) { zone.addEventListener( ev, function ( e ) { e.preventDefault(); zone.classList.remove( 'is-over' ); } ); } );
		zone.addEventListener( 'drop', function ( e ) { var f = e.dataTransfer.files[ 0 ]; if ( f ) onFile( f ); } );
	}

	function uploadUI( root ) {
		var prog = root.querySelector( '[data-uf-progress]' ), bar = prog.querySelector( '.uf-progress-bar span' ), txt = root.querySelector( '[data-uf-progress-text]' ), err = root.querySelector( '[data-uf-upload-error]' ), drop = root.querySelector( '[data-uf-drop]' );
		return {
			start: function ( f ) { err.hidden = true; prog.hidden = false; drop.classList.add( 'is-busy' ); bar.style.width = '0%'; txt.textContent = 'Uploading ' + f.name + '…'; },
			progress: function ( p, t ) { bar.style.width = Math.round( p * 100 ) + '%'; txt.textContent = t; },
			fail: function ( e ) { prog.hidden = true; drop.classList.remove( 'is-busy' ); err.hidden = false; err.textContent = e.message; },
		};
	}

	function wireChatImport( chatBox, projectId, getPrompt, onDone, shouldConfirm ) {
		if ( ! chatBox ) return;
		var copyBtn = chatBox.querySelector( '[data-uf-copy-prompt]' ),
			dlBtn = chatBox.querySelector( '[data-uf-download-prompt]' ),
			copyMsg = chatBox.querySelector( '[data-uf-copy-msg]' ),
			jsonEl = chatBox.querySelector( '[data-uf-chat-json]' ),
			statusEl = chatBox.querySelector( '[data-uf-json-status]' ),
			pasteBtn = chatBox.querySelector( '[data-uf-paste-json]' ),
			jsonFile = chatBox.querySelector( '[data-uf-json-file]' ),
			importBtn = chatBox.querySelector( '[data-uf-import-json]' ),
			chatErr = chatBox.querySelector( '[data-uf-chat-error]' );

		function copyPrompt( onDoneCopy ) {
			var promptText = getPrompt ? ( getPrompt() || '' ) : ( C.chatPrompt || '' );
			function okCopy() {
				if ( copyMsg ) copyMsg.textContent = projectId ? 'Project-aware prompt copied (includes real image & CSV names)! Attach your report in ChatGPT / Claude / Gemini and paste it.' : 'Prompt copied! Attach your report in ChatGPT / Claude / Gemini and paste it.';
				if ( onDoneCopy ) onDoneCopy();
			}
			function fallbackCopy() {
				var ta = document.createElement( 'textarea' ); ta.value = promptText; document.body.appendChild( ta ); ta.select();
				try { document.execCommand( 'copy' ); okCopy(); } catch {}
				document.body.removeChild( ta );
			}
			if ( navigator.clipboard && navigator.clipboard.writeText ) {
				navigator.clipboard.writeText( promptText ).then( okCopy ).catch( fallbackCopy );
			} else {
				fallbackCopy();
			}
		}

		function validateJsonPreview() {
			if ( ! statusEl || ! jsonEl ) return;
			var raw = jsonEl.value.trim();
			statusEl.classList.remove( 'is-ok', 'is-bad' );
			if ( ! raw ) {
				statusEl.textContent = '';
				statusEl.hidden = true;
				return;
			}
			statusEl.hidden = false;
			var cleaned = raw.replace( /^```(?:json)?\s*/i, '' ).replace( /\s*```$/i, '' ).trim();
			var parsed = null;
			try { parsed = JSON.parse( cleaned ); } catch {
				var s = cleaned.indexOf( '{' ), e = cleaned.lastIndexOf( '}' );
				if ( s !== -1 && e > s ) {
					try { parsed = JSON.parse( cleaned.slice( s, e + 1 ) ); } catch {}
				}
			}
			if ( parsed && typeof parsed === 'object' && ! Array.isArray( parsed ) ) {
				var subs = Array.isArray( parsed.subsystems ) ? parsed.subsystems.length : 0;
				var sims = Array.isArray( parsed.subsystems ) ? parsed.subsystems.filter( function ( x ) { return x && x.sim && x.sim.template; } ).length : 0;
				statusEl.classList.add( 'is-ok' );
				statusEl.textContent = '✓ Ready · ' + subs + ' subsystem' + ( subs === 1 ? '' : 's' ) + ' · ' + sims + ' simulation' + ( sims === 1 ? '' : 's' );
			} else {
				statusEl.classList.add( 'is-bad' );
				statusEl.textContent = 'Incomplete JSON — copy the full { … } reply.';
			}
		}

		if ( copyBtn ) {
			copyBtn.addEventListener( 'click', function () { copyPrompt(); } );
		}
		var openBtn = chatBox.querySelector( '[data-uf-copy-open]' );
		var pickBtns = chatBox.querySelectorAll( '[data-uf-ai-pick]' );
		var AI_NAMES = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini' };
		var activePick = ( chatBox.querySelector( '[data-uf-ai-pick].is-active' ) && chatBox.querySelector( '[data-uf-ai-pick].is-active' ).getAttribute( 'data-uf-ai-pick' ) ) || 'chatgpt';
		if ( pickBtns.length && openBtn ) {
			pickBtns.forEach( function ( pb ) {
				pb.addEventListener( 'click', function () {
					activePick = pb.getAttribute( 'data-uf-ai-pick' ) || 'chatgpt';
					var url = pb.getAttribute( 'data-uf-url' ) || ( C.chatLinks && C.chatLinks[ activePick ] ) || '';
					pickBtns.forEach( function ( x ) {
						var on = x === pb;
						x.classList.toggle( 'is-active', on );
						x.setAttribute( 'aria-pressed', on ? 'true' : 'false' );
					} );
					if ( url ) openBtn.setAttribute( 'data-uf-copy-open', url );
					openBtn.textContent = 'Open in ' + ( AI_NAMES[ activePick ] || 'AI' ) + ' ↗';
				} );
			} );
		}
		if ( dlBtn ) {
			dlBtn.addEventListener( 'click', function () {
				var promptText = getPrompt ? ( getPrompt() || '' ) : ( C.chatPrompt || '' );
				var fname = projectId ? ( 'unfold-project-' + projectId + '-prompt.txt' ) : 'unfold-prompt.txt';
				var blob = new Blob( [ promptText ], { type: 'text/plain;charset=utf-8' } );
				var url = URL.createObjectURL( blob );
				var a = document.createElement( 'a' );
				a.href = url;
				a.download = fname;
				document.body.appendChild( a );
				a.click();
				document.body.removeChild( a );
				setTimeout( function () { URL.revokeObjectURL( url ); }, 1000 );
				if ( copyMsg ) copyMsg.textContent = 'Downloaded ' + fname + ' — upload it with your report in ChatGPT / Claude / Gemini.';
			} );
		}
		chatBox.querySelectorAll( '[data-uf-copy-open]' ).forEach( function ( btn ) {
			btn.addEventListener( 'click', function () {
				var baseUrl = btn.getAttribute( 'data-uf-copy-open' ) || '';
				var promptText = getPrompt ? ( getPrompt() || '' ) : ( C.chatPrompt || '' );
				var label = AI_NAMES[ activePick ] || 'AI';
				var res = buildChatPrefillUrl( activePick, baseUrl, promptText );
				copyPrompt( function () {
					if ( copyMsg ) {
						copyMsg.textContent = res.prefilled
							? ( 'Opened ' + label + ' with your prompt pre-filled (and copied as backup). Attach your PDF report and send.' )
							: ( 'Prompt copied! Press Ctrl+V in ' + label + ' and attach your PDF report.' );
					}
				} );
				if ( res.url ) window.open( res.url, '_blank', 'noopener,noreferrer' );
			} );
		} );
		if ( pasteBtn && jsonEl ) {
			pasteBtn.addEventListener( 'click', function () {
				if ( navigator.clipboard && navigator.clipboard.readText ) {
					navigator.clipboard.readText().then( function ( txt ) {
						if ( txt ) {
							jsonEl.value = txt;
							validateJsonPreview();
							if ( chatErr ) chatErr.hidden = true;
						}
					} ).catch( function () {
						if ( chatErr ) { chatErr.hidden = false; chatErr.textContent = 'Clipboard access was blocked by the browser — paste directly with Ctrl+V.'; }
						jsonEl.focus();
					} );
				} else {
					jsonEl.focus();
				}
			} );
		}
		if ( jsonFile && jsonEl ) {
			jsonFile.addEventListener( 'change', function () {
				var f = jsonFile.files && jsonFile.files[ 0 ];
				jsonFile.value = '';
				if ( ! f ) return;
				f.text().then( function ( txt ) {
					jsonEl.value = txt;
					validateJsonPreview();
				} ).catch( function () {} );
			} );
		}
		if ( jsonEl ) {
			jsonEl.addEventListener( 'input', validateJsonPreview );
			validateJsonPreview();
		}
		if ( importBtn && jsonEl ) {
			var origLabel = importBtn.textContent;
			function runImport( raw ) {
				chatErr.hidden = true; importBtn.disabled = true; importBtn.textContent = 'Importing…';
				api( 'POST', '/projects/import-json', { json: raw, project: projectId || 0 } ).then( function ( p ) {
					onDone( p );
				} ).catch( function ( e ) {
					importBtn.disabled = false; importBtn.textContent = origLabel;
					chatErr.hidden = false; chatErr.textContent = e.message;
				} );
			}
			importBtn.addEventListener( 'click', function () {
				var raw = jsonEl.value.trim();
				if ( ! raw ) {
					chatErr.hidden = false; chatErr.textContent = 'Paste the JSON output from your AI chat first.'; jsonEl.focus(); return;
				}
				if ( shouldConfirm && shouldConfirm() ) {
					var prev = chatBox.querySelector( '.uf-import-confirm' );
					if ( prev ) prev.remove();
					var box = h( '<div class="uf-confirm uf-import-confirm" role="alertdialog" aria-modal="true"><p>You have unsaved form edits. Importing this JSON will replace your current unsaved values. Continue?</p><p class="uf-actions"><button type="button" class="uf-btn uf-btn--small" data-yes>Replace &amp; import</button> <button type="button" class="uf-btn uf-btn--small uf-btn--ghost" data-no>Keep current edits</button></p></div>' );
					importBtn.parentNode.parentNode.appendChild( box );
					box.querySelector( '[data-yes]' ).focus();
					box.querySelector( '[data-no]' ).addEventListener( 'click', function () { box.remove(); importBtn.focus(); } );
					box.querySelector( '[data-yes]' ).addEventListener( 'click', function () { box.remove(); runImport( raw ); } );
					return;
				}
				runImport( raw );
			} );
		}
	}

	document.querySelectorAll( '[data-uf-discard-form]' ).forEach( function ( dform ) {
		var dbtn = dform.querySelector( '[data-uf-discard-btn]' );
		if ( ! dbtn ) return;
		var confirmed = false;
		dform.addEventListener( 'submit', function ( e ) {
			if ( confirmed ) return;
			e.preventDefault();
			var prev = dform.querySelector( '.uf-discard-confirm' );
			if ( prev ) prev.remove();
			dbtn.hidden = true;
			var box = h( '<div class="uf-discard-confirm" role="alertdialog" aria-modal="true"><span>Discard this draft?</span> <button type="button" class="uf-btn uf-btn--small" data-yes>Discard</button> <button type="button" class="uf-btn uf-btn--small uf-btn--ghost" data-no>Cancel</button></div>' );
			dform.appendChild( box );
			box.querySelector( '[data-yes]' ).focus();
			box.querySelector( '[data-no]' ).addEventListener( 'click', function () { box.remove(); dbtn.hidden = false; dbtn.focus(); } );
			box.querySelector( '[data-yes]' ).addEventListener( 'click', function () { confirmed = true; dform.submit(); } );
		} );
	} );

	var dash = document.getElementById( 'uf-upload' );
	if ( dash ) {
		var tabs = Array.prototype.slice.call( dash.querySelectorAll( '[data-uf-upload-tab]' ) );
		var panels = dash.querySelectorAll( '[data-uf-upload-panel]' );
		function activateTab( tab, moveFocus ) {
			var target = tab.getAttribute( 'data-uf-upload-tab' );
			tabs.forEach( function ( t ) {
				var on = t.getAttribute( 'data-uf-upload-tab' ) === target;
				t.classList.toggle( 'is-active', on );
				t.setAttribute( 'aria-selected', on ? 'true' : 'false' );
				t.setAttribute( 'tabindex', on ? '0' : '-1' );
			} );
			panels.forEach( function ( p ) {
				p.hidden = p.getAttribute( 'data-uf-upload-panel' ) !== target;
			} );
			if ( moveFocus ) tab.focus();
		}
		tabs.forEach( function ( tab, idx ) {
			tab.addEventListener( 'click', function () { activateTab( tab, false ); } );
			tab.addEventListener( 'keydown', function ( e ) {
				if ( e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End' ) {
					e.preventDefault();
					var next = idx;
					if ( e.key === 'ArrowRight' ) next = ( idx + 1 ) % tabs.length;
					else if ( e.key === 'ArrowLeft' ) next = ( idx - 1 + tabs.length ) % tabs.length;
					else if ( e.key === 'Home' ) next = 0;
					else if ( e.key === 'End' ) next = tabs.length - 1;
					activateTab( tabs[ next ], true );
				}
			} );
		} );

		var ui = uploadUI( dash );
		var dashAi = mountAi( dash.querySelector( '[data-uf-ai]' ) );
		bindDrop( dash.querySelector( '[data-uf-drop]' ), function ( f ) {
			if ( dashAi && ! dashAi.hasCredentials() ) {
				var errEl = dash.querySelector( '[data-uf-upload-error]' );
				if ( errEl ) errEl.hidden = true;
				dashAi.setError( 'Paste your API key above before uploading.' );
				dashAi.focusKey();
				return;
			}
			upload( f, 0, ui, function () { return dashAi ? dashAi.payload() : null; }, false ).then( function ( p ) { location.href = C.workspace + ( C.workspace.indexOf( '?' ) === -1 ? '?' : '&' ) + 'project=' + p.id; } ).catch( ui.fail );
		} );
		var chatBox = dash.querySelector( '[data-uf-chat-import]' );
		if ( chatBox ) {
			var chatDrop = chatBox.querySelector( '[data-uf-chat-drop]' ),
				chatProg = chatBox.querySelector( '[data-uf-chat-progress]' ),
				chatBar = chatProg ? chatProg.querySelector( '.uf-progress-bar span' ) : null,
				chatProgTxt = chatBox.querySelector( '[data-uf-chat-progress-text]' ),
				chatErrBox = chatBox.querySelector( '[data-uf-chat-error]' );
			if ( chatDrop && chatProg ) {
				var chatUi = {
					start: function ( f ) { chatErrBox.hidden = true; chatProg.hidden = false; chatDrop.classList.add( 'is-busy' ); chatBar.style.width = '0%'; chatProgTxt.textContent = 'Uploading ' + f.name + ' (no API)…'; },
					progress: function ( p, t ) { chatBar.style.width = Math.round( p * 100 ) + '%'; chatProgTxt.textContent = t; },
					fail: function ( e ) { chatProg.hidden = true; chatDrop.classList.remove( 'is-busy' ); chatErrBox.hidden = false; chatErrBox.textContent = e.message; },
				};
				bindDrop( chatDrop, function ( f ) {
					upload( f, 0, chatUi, null, true ).then( function ( p ) {
						location.href = C.workspace + ( C.workspace.indexOf( '?' ) === -1 ? '?' : '&' ) + 'project=' + p.id;
					} ).catch( chatUi.fail );
				} );
			}
			wireChatImport( chatBox, 0, function () { return C.chatPrompt || ''; }, function ( p ) {
				location.href = C.workspace + ( C.workspace.indexOf( '?' ) === -1 ? '?' : '&' ) + 'project=' + p.id;
			} );
		}
	}

	/* ------------------------------------------------------------------
	 * Workspace
	 * ---------------------------------------------------------------- */
	var ws = document.getElementById( 'uf-workspace' );
	if ( ! ws || ! C.project ) return;

	var P = null, form = null, dirty = false, dirtyWhileSaving = false, manualEmpty = false, forceChatImport = false, saving = null, pollT = null, saveT = null, tickT = null;
	function prefersReducedMotion() { return typeof window.matchMedia === 'function' && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches; }

	function load() { return api( 'GET', '/projects/' + C.project ).then( function ( p ) { P = p; render(); } ); }
	function schedulePoll( ms ) {
		clearTimeout( pollT );
		pollT = setTimeout( function () {
			load().catch( function () {
				var meta = ws.querySelector( '.uf-extract-meta' );
				if ( meta ) meta.textContent = 'Connection interrupted — retrying…';
				schedulePoll( 8000 );
			} );
		}, ms );
	}

	// "1:42 so far · usually about 4 min" — the reader is one AI request, so there is no true
	// percentage; the typical time comes from earlier projects read on this site (none: not shown).
	function readTiming( since, typical ) {
		var el = Math.max( 0, Date.now() / 1000 - since ), t = Math.floor( el / 60 ) + ':' + String( Math.floor( el % 60 ) ).padStart( 2, '0' ) + ' so far';
		if ( typical ) t += el < typical ? ' · usually about ' + Math.max( 1, Math.round( typical / 60 ) ) + ' min' : ' · taking longer than usual';
		return t;
	}

	function render() {
		clearTimeout( pollT );
		clearInterval( tickT );
		tickT = null;
		var s = P.state, direct = !! P.direct_publish, html = stepper( s, direct );
		var manifest = ( P.manifest && typeof P.manifest === 'object' ) ? P.manifest : {};
		var totals = manifest.totals || {}, filesLine = P.zip ? '<p class="uf-muted">' + esc( P.zip ) + ' · ' + ( manifest.count || 0 ) + ' files (' + Object.keys( totals ).map( function ( k ) { return ( totals[ k ] || 0 ) + ' ' + esc( k ); } ).join( ', ' ) + ')</p>' : '';

		if ( s === 'queued' || s === 'extracting' ) {
			if ( s === 'queued' && ! P.worker_online ) {
				html += '<div class="uf-state-card"><div><h2 class="uf-h3">Uploaded — waiting for the AI reader</h2>'
					+ '<p>Your files are saved. The AI reader that fills in the form is not running right now, so nothing is happening yet. It will start on its own as soon as the site administrator turns it on; you can leave this page.</p>'
					+ filesLine
					+ '<p class="uf-actions"><button type="button" class="uf-btn uf-btn--ghost" data-uf-switch-sub>Use My AI Subscription instead (no waiting)</button></p>'
					+ '</div></div>';
				if ( forceChatImport ) html += buildProjectChatCard( true, filesLine );
				schedulePoll( 15000 );
				ws.innerHTML = html;
				var subBtnQ = ws.querySelector( '[data-uf-switch-sub]' );
				if ( subBtnQ ) subBtnQ.addEventListener( 'click', function () { forceChatImport = true; render(); } );
				if ( forceChatImport ) {
					wireChatImport( ws.querySelector( '[data-uf-proj-chat]' ), C.project, function () { return ( P && P.chatPrompt ) || C.chatPrompt || ''; }, function ( p ) {
						P = p; forceChatImport = false; render();
					} );
				}
				return;
			}
			var ep = formatExtractProgress( s, P.job );
			html += '<div class="uf-state-card uf-state-card--busy"><div class="uf-spinner" aria-hidden="true"></div><div class="uf-extract-body">'
				+ '<h2 class="uf-h3">' + esc( ep.title ) + '</h2>'
				+ '<div class="uf-progress uf-extract-prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + ep.pct + '">'
				+ '<div class="uf-progress-bar"><span style="width:' + ep.pct + '%"></span></div>'
				+ '<p class="uf-extract-meta"><strong>' + ep.pct + '%</strong>' + ( ep.detail ? ' · ' + esc( ep.detail ) : '' ) + '</p></div>'
				+ '<ul class="uf-extract-stages">' + ep.milestones.map( function ( m ) {
					var icon = m.status === 'done' ? '✓' : ( m.status === 'active' ? '•' : '○' );
					var stLbl = m.status === 'done' ? ' (done)' : ( m.status === 'active' ? ' (in progress)' : ' (pending)' );
					return '<li class="is-' + m.status + '"' + ( m.status === 'active' ? ' aria-current="step"' : '' ) + '><span aria-hidden="true">' + icon + '</span> ' + esc( m.label ) + '<span class="screen-reader-text">' + stLbl + '</span></li>';
				} ).join( '' ) + '</ul>'
				+ ( s === 'extracting' && P.job && P.job.claimed_at ? '<p class="uf-muted" data-uf-since="' + ( P.job.claimed_at - ( P.now - Date.now() / 1000 ) ) + '" data-uf-typical="' + ( P.typical_s || 0 ) + '">' + readTiming( P.job.claimed_at - ( P.now - Date.now() / 1000 ), P.typical_s ) + '</p>' : '' )
				+ '<p class="uf-muted">You can leave this page.</p>'
				+ filesLine + '</div></div>';
			schedulePoll( s === 'extracting' ? 2000 : 5000 );
			if ( s === 'extracting' ) {
				tickT = setInterval( function () {
					var n = ws.querySelector( '[data-uf-since]' );
					if ( n ) n.textContent = readTiming( +n.dataset.ufSince, +n.dataset.ufTypical );
				}, 1000 );
			}
		} else if ( s === 'failed' ) {
			html += '<div class="uf-state-card uf-state-card--alert"><div><h2 class="uf-h3">The AI could not finish reading this project</h2><p class="uf-muted">' + esc( ( P.job && P.job.error ) || 'Unknown error.' ) + '</p>' + filesLine
				+ '<div class="uf-ai-box" data-uf-ai></div>'
				+ '<p class="uf-actions"><button type="button" class="uf-btn" data-uf-retry>Try again</button>'
				+ ' <button type="button" class="uf-btn uf-btn--ghost" data-uf-switch-sub>Use My AI Subscription instead (no API key)</button></p></div></div>';
			if ( forceChatImport ) html += buildProjectChatCard( true, filesLine );
		} else if ( s === 'submitted' ) {
			var revLabel = P.reviewer_name ? ( 'Submitted — waiting for ' + esc( P.reviewer_name ) ) : 'Submitted — waiting for your instructor';
			html += '<div class="uf-state-card"><div><h2 class="uf-h3">' + revLabel + '</h2><p>You will see the decision here. The project cannot be edited while it is being reviewed.</p><p class="uf-actions"><a class="uf-btn uf-btn--ghost" href="' + esc( previewUrl() ) + '">Preview the page</a></p></div></div>';
		} else if ( s === 'approved' ) {
			html += '<div class="uf-state-card uf-state-card--ok"><div><h2 class="uf-h3">Published</h2><p>Your project is live on the site.</p><p class="uf-actions"><a class="uf-btn" href="' + esc( P.url ) + '">View the live page</a></p></div></div>';
		}

		if ( P.review && ( s === 'changes' || s === 'review' ) && P.review.decision === 'changes' && P.review.note ) {
			html += '<div class="uf-alert uf-alert--warn" role="status"><strong>Your instructor returned the project with notes:</strong><br>' + esc( P.review.note ) + '</div>';
		}

		function buildProjectChatCard( isEmpty, metaLine ) {
			var chatLinks = C.chatLinks || {};
			var uChat = esc( chatLinks.chatgpt || 'https://chatgpt.com/' );
			var uClaude = esc( chatLinks.claude || 'https://claude.ai/' );
			var uGemini = esc( chatLinks.gemini || 'https://gemini.google.com/' );
			var body = '<div class="uf-chat-step-row">'
					+ '<div class="uf-chat-step-title"><span class="uf-gemini-num">1</span><div><strong>Open your AI chat with the project prompt</strong><small>Includes your uploaded PNG figures, CSV column headers, and QCar 2 simulation templates. Attach your PDF report in the chat.</small></div></div>'
					+ '<div class="uf-ai-bar">'
						+ '<div class="uf-ai-seg" role="group" aria-label="Choose AI chat">'
							+ '<button type="button" class="is-active" aria-pressed="true" data-uf-ai-pick="chatgpt" data-uf-url="' + uChat + '">ChatGPT</button>'
							+ '<button type="button" aria-pressed="false" data-uf-ai-pick="claude" data-uf-url="' + uClaude + '">Claude</button>'
							+ '<button type="button" aria-pressed="false" data-uf-ai-pick="gemini" data-uf-url="' + uGemini + '">Gemini</button>'
						+ '</div>'
						+ '<button type="button" class="uf-btn" data-uf-copy-open="' + uChat + '">Open in ChatGPT ↗</button>'
						+ '<span class="uf-link-row"><button type="button" class="uf-link-btn" data-uf-copy-prompt>Copy prompt</button><span aria-hidden="true">·</span><button type="button" class="uf-link-btn" data-uf-download-prompt>Download .txt</button></span>'
					+ '</div>'
					+ '<p class="uf-ai-msg" data-uf-copy-msg aria-live="polite"></p>'
				+ '</div>'
				+ '<div class="uf-chat-divider"></div>'
				+ '<div class="uf-chat-step-row">'
					+ '<div class="uf-chat-step-title"><span class="uf-gemini-num">2</span><div><strong>Paste the JSON reply</strong><small>Your figures, CSVs, and simulations attach automatically.</small></div></div>'
					+ '<div>'
						+ '<div class="uf-chat-json-head"><span>JSON output</span>'
							+ '<span class="uf-link-row"><button type="button" class="uf-link-btn" data-uf-paste-json>Paste</button><span aria-hidden="true">·</span>'
							+ '<label class="uf-link-btn uf-chat-upload"><input type="file" accept=".json,application/json" data-uf-json-file class="screen-reader-text">Load .json</label></span>'
						+ '</div>'
						+ '<textarea class="uf-chat-json" data-uf-chat-json rows="4" aria-label="Paste JSON reply" placeholder="{ &quot;schema_version&quot;: &quot;0.2&quot;, ... }"></textarea>'
					+ '</div>'
					+ '<div class="uf-chat-submit">'
						+ '<button type="button" class="uf-btn" data-uf-import-json>Import &amp; attach files →</button>'
						+ '<span class="uf-json-status" data-uf-json-status aria-live="polite" hidden></span>'
					+ '</div>'
				+ '</div>'
				+ '<div class="uf-alert uf-alert--error" data-uf-chat-error role="alert" hidden></div>';
			if ( isEmpty ) {
				return '<div class="uf-chat-import uf-chat-card uf-chat-import--proj" data-uf-proj-chat>'
					+ '<div class="uf-chat-card-head"><h2 class="uf-h3">Finish importing with your AI subscription</h2>' + metaLine + '</div>'
					+ body
					+ '<div class="uf-chat-footer"><button type="button" class="uf-link-btn" data-uf-show-manual>Or fill the form manually instead</button></div>'
					+ '</div>';
			}
			return '<details class="uf-chat-import uf-chat-import--proj" data-uf-proj-chat>'
				+ '<summary class="uf-chat-summary">Re-import or update from AI chat JSON</summary>'
				+ '<div style="margin-top:12px">' + body + '</div>'
				+ '</details>';
		}

		var editing = ( s === 'review' || s === 'changes' ) && P.editable;
		var showForm = editing && ( !! P.data || manualEmpty );
		if ( editing && ! showForm ) {
			html += buildProjectChatCard( true, filesLine );
		} else if ( editing ) {
			var revPick = '';
			if ( ! direct && Array.isArray( P.reviewers ) && P.reviewers.length ) {
				revPick = '<label class="uf-reviewer-pick"><span>Instructor</span><select data-uf-reviewer>'
					+ '<option value="0">Lead / Any available instructor</option>'
					+ P.reviewers.map( function ( r ) {
						return '<option value="' + esc( r.id ) + '"' + ( +P.reviewer_id === +r.id ? ' selected' : '' ) + '>' + esc( r.name + ( r.is_lead ? ' (Lead)' : '' ) ) + '</option>';
					} ).join( '' )
					+ '</select></label>';
			}
			html += '<div class="uf-editor-intro"><div><h2 class="uf-h3">Check what Unfold found</h2><p class="uf-muted">Everything below was read from your report. Fix anything wrong, fill in what is missing, and mark each number <strong>✓ Confirmed</strong> once you have checked it. Values that do not exist in your project can be marked <em>Doesn’t apply</em>. Never guess a number.</p>' + filesLine + '</div>'
				+ '<div class="uf-editor-meter" data-uf-meter></div></div>'
				+ buildProjectChatCard( false, filesLine )
				+ '<details class="uf-replace" data-uf-replace>'
					+ '<summary>' + ( P.zip ? 'Replace uploaded ZIP or report files' : 'Upload ZIP / report to attach images & CSVs' ) + '</summary>'
					+ '<div class="uf-replace-body">'
						+ '<label class="uf-drop uf-drop--small" data-uf-replace-drop><input type="file" accept=".pdf,.docx,.zip,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/zip" class="screen-reader-text">'
						+ '<span class="uf-drop-icon" aria-hidden="true">⤒</span><strong>Drop a ZIP or report here to attach or update project files</strong><span>Attaches referenced images &amp; CSVs without overwriting your form edits.</span></label>'
						+ '<div class="uf-progress" data-uf-replace-progress hidden><div class="uf-progress-bar"><span></span></div><p data-uf-replace-progress-text></p></div>'
						+ '<div class="uf-alert uf-alert--error" data-uf-replace-error role="alert" hidden></div>'
					+ '</div>'
				+ '</details>'
				+ '<div class="uf-errors" data-uf-errors></div>'
				+ mediaNotes()
				+ '<div class="uf-form-host" data-uf-form></div>'
				+ '<div class="uf-save-alert" data-uf-save-alert></div>'
				+ '<div class="uf-savebar" role="region" aria-label="Save and submit"><span class="uf-save-status" data-uf-save-status aria-live="polite"></span>'
				+ revPick
				+ '<a class="uf-btn uf-btn--ghost" href="' + esc( previewUrl() ) + '" data-uf-preview>Preview</a>'
				+ '<button class="uf-btn uf-btn--ghost" data-uf-save>Save</button>'
				+ '<button class="uf-btn" data-uf-submit>' + ( direct ? 'Publish' : 'Submit for review' ) + '</button></div>';
		}
		ws.innerHTML = html;

		var subBtnF = ws.querySelector( '[data-uf-switch-sub]' );
		if ( subBtnF ) subBtnF.addEventListener( 'click', function () { forceChatImport = true; render(); } );

		if ( editing || forceChatImport ) {
			var manualBtn = ws.querySelector( '[data-uf-show-manual]' );
			if ( manualBtn ) {
				manualBtn.addEventListener( 'click', function () {
					manualEmpty = true;
					forceChatImport = false;
					render();
				} );
			}
			wireChatImport( ws.querySelector( '[data-uf-proj-chat]' ), C.project, function () { return ( P && P.chatPrompt ) || C.chatPrompt || ''; }, function ( p ) {
				P = p;
				manualEmpty = false;
				forceChatImport = false;
				dirty = false;
				render();
				status( 'Imported JSON and attached files (' + ( p.attachments ? p.attachments.length : 0 ) + ' media/data files).' );
			}, function () { return showForm && dirty; } );
		}

		var replaceBox = ws.querySelector( '[data-uf-replace]' );
		if ( replaceBox ) {
			var rDrop = replaceBox.querySelector( '[data-uf-replace-drop]' ),
				rProg = replaceBox.querySelector( '[data-uf-replace-progress]' ),
				rBar = rProg ? rProg.querySelector( '.uf-progress-bar span' ) : null,
				rTxt = replaceBox.querySelector( '[data-uf-replace-progress-text]' ),
				rErr = replaceBox.querySelector( '[data-uf-replace-error]' );
			if ( rDrop && rProg ) {
				var rUi = {
					start: function ( f ) { rErr.hidden = true; rProg.hidden = false; rDrop.classList.add( 'is-busy' ); rBar.style.width = '0%'; rTxt.textContent = 'Uploading ' + f.name + '…'; },
					progress: function ( p, t ) { rBar.style.width = Math.round( p * 100 ) + '%'; rTxt.textContent = t; },
					fail: function ( e ) { rProg.hidden = true; rDrop.classList.remove( 'is-busy' ); rErr.hidden = false; rErr.textContent = e.message; },
				};
				bindDrop( rDrop, function ( f ) {
					save().catch( function () {} ).then( function () {
						return upload( f, C.project, rUi, null, true );
					} ).then( function ( p ) {
						P = p;
						render();
						status( 'Files updated from ' + f.name + '.' );
					} ).catch( rUi.fail );
				} );
			}
		}

		var retryAi = mountAi( ws.querySelector( '[data-uf-ai]' ) );
		var retry = ws.querySelector( '[data-uf-retry]' );
		if ( retry ) retry.addEventListener( 'click', function () {
			if ( retryAi && ! retryAi.hasCredentials() ) {
				retryAi.setError( 'Paste your API key above before retrying.' );
				retryAi.focusKey();
				return;
			}
			retry.disabled = true;
			api( 'POST', '/projects/' + C.project + '/extract', { ai: retryAi ? retryAi.payload() : undefined } ).then( function ( p ) { P = p; render(); } ).catch( function ( e ) {
				retry.disabled = false;
				if ( retryAi ) {
					retryAi.setError( e.message );
				} else {
					var card = ws.querySelector( '.uf-state-card' );
					if ( card ) card.insertAdjacentHTML( 'beforeend', '<p class="uf-alert uf-alert--error">' + esc( e.message ) + '</p>' );
				}
			} );
		} );

		if ( showForm ) mountEditor();
	}

	function previewUrl() { return C.workspace + ( C.workspace.indexOf( '?' ) === -1 ? '?' : '&' ) + 'project=' + C.project + '&preview=1'; }

	function mediaNotes() {
		var n = P.media_notes || {}, keys = Object.keys( n );
		if ( ! keys.length ) return '';
		return '<div class="uf-alert uf-alert--warn" role="status"><strong>' + ( keys.length === 1 ? 'One figure or video' : keys.length + ' figures or videos' ) + ' will not show as expected:</strong><ul>'
			+ keys.map( function ( k ) { return '<li><code>' + esc( k ) + '</code>: ' + esc( n[ k ] ) + '</li>'; } ).join( '' ) + '</ul></div>';
	}

	function mountEditor() {
		var data = P.data || { schema_version: '0.1' };
		form = window.UnfoldForm.mount( ws.querySelector( '[data-uf-form]' ), {
			schema: C.schema, data: data, files: P.files || [],
			onChange: function () { dirty = true; if ( saving ) dirtyWhileSaving = true; status( 'Unsaved changes' ); clearSaveError(); meter(); clearTimeout( saveT ); saveT = setTimeout( function () { save().catch( function () {} ); }, 2500 ); },
		} );
		meter();
		showErrors( P.errors );
		ws.querySelector( '[data-uf-save]' ).addEventListener( 'click', function () { save().catch( function ( e ) { showSaveError( e.message ); } ); } );
		ws.querySelector( '[data-uf-submit]' ).addEventListener( 'click', submit );
		ws.querySelector( '[data-uf-preview]' ).addEventListener( 'click', function ( e ) {
			if ( dirty ) {
				e.preventDefault();
				var href = this.href;
				save().then( function () { location.href = href; } ).catch( function ( err ) {
					showSaveError( err.message, href );
				} );
			}
		} );
		status( P.valid ? 'All changes saved' : '' );
	}

	function meter() {
		var c = form.counts(), pct = c.tracked ? Math.round( 100 * c.confirmed / c.tracked ) : 0;
		var m = ws.querySelector( '[data-uf-meter]' );
		if ( ! m ) return;
		var sub = c.confirmed + ' of ' + c.tracked + ' reviewed';
		if ( c.na ) sub += ' (' + c.na + ' N/A)';
		if ( c.missing ) sub += ' · ' + c.missing + ' missing';
		m.innerHTML = '<p class="uf-editor-meter-num">' + pct + '%</p><p class="uf-muted">' + esc( sub ) + '</p><div class="uf-meter"><span style="width:' + pct + '%"></span></div>';
	}

	function status( t ) { var s = ws.querySelector( '[data-uf-save-status]' ); if ( s ) s.textContent = t; }

	function clearSaveError() {
		var host = ws.querySelector( '[data-uf-save-alert]' );
		if ( host ) host.innerHTML = '';
	}

	function showSaveError( message, previewHref ) {
		var host = ws.querySelector( '[data-uf-save-alert]' );
		if ( ! host ) return;
		host.innerHTML = '<div class="uf-alert uf-alert--error" role="alert"><p><strong>Could not save your changes:</strong> ' + esc( message ) + '</p>'
			+ '<p class="uf-actions"><button type="button" class="uf-btn uf-btn--small" data-uf-retry-save>Retry save</button>'
			+ ( previewHref ? ' <a class="uf-btn uf-btn--small uf-btn--ghost" href="' + esc( previewHref ) + '">Preview last saved version</a>' : '' )
			+ '</p></div>';
		var retrySave = host.querySelector( '[data-uf-retry-save]' );
		if ( retrySave ) {
			retrySave.addEventListener( 'click', function () {
				save().then( function () { if ( previewHref ) location.href = previewHref; } ).catch( function ( e ) { showSaveError( e.message, previewHref ); } );
			} );
			retrySave.focus();
		}
	}

	function showErrors( errors ) {
		var box = ws.querySelector( '[data-uf-errors]' );
		if ( ! box ) return;
		if ( ! errors || ! errors.length ) { box.innerHTML = ''; return; }
		var cap = 30;
		var extra = errors.length > cap ? '<p class="uf-muted uf-errors-more">Showing first ' + cap + ' of ' + errors.length + ' notes. Save after fixing to see the rest.</p>' : '';
		box.innerHTML = '<div class="uf-alert uf-alert--warn" role="status"><strong>' + errors.length + ( errors.length === 1 ? ' note to review' : ' notes to review' ) + ( P && P.direct_publish ? ' (you can still publish):</strong><ul>' : ' (you can still submit):</strong><ul>' ) + errors.slice( 0, cap ).map( function ( e ) {
			var i = e.indexOf( ': ' ), path = i > 0 ? e.slice( 0, i ) : '', msg = i > 0 ? e.slice( i + 2 ) : e;
			return '<li>' + ( path && path !== '(top level)' ? '<button type="button" class="uf-linkbtn" data-path="' + esc( path ) + '">' + esc( pretty( path ) ) + '</button> — ' : '' ) + esc( msg ) + '</li>';
		} ).join( '' ) + '</ul>' + extra + '</div>';
		box.querySelectorAll( '[data-path]' ).forEach( function ( b ) { b.addEventListener( 'click', function () { form.focusPath( b.getAttribute( 'data-path' ) ); } ); } );
	}

	var PRETTY_NAMES = {
		meta: 'Basics', title: 'Project title', credit: 'Names on project', question: 'The question', headline: 'Headline result',
		short_description: 'Summary', platform: 'Platform', goal: 'Goal', problem_statement: 'The problem', objectives: 'Objectives',
		success_criteria: 'Success criteria', environment: 'Environment', sensors: 'Sensors', subsystems: 'Subsystems',
		connections: 'Connections', data_files: 'Data files', results: 'Results', metrics: 'Measured results', media: 'Figures & videos',
		parameters: 'Parameters', source_ref: 'Where in report', code_files: 'Code files', sim: 'Simulation', student_approved: 'Simulation checked',
	};
	function pretty( path ) {
		return path.split( '.' ).map( function ( seg ) {
			var m = seg.match( /^([^\[]+)\[(\d+)\]$/ );
			if ( m ) {
				var base = PRETTY_NAMES[ m[ 1 ] ] || m[ 1 ].replace( /_/g, ' ' );
				return base.replace( /s$/, '' ) + ' ' + ( +m[ 2 ] + 1 );
			}
			return PRETTY_NAMES[ seg ] || seg.replace( /_/g, ' ' );
		} ).join( ' › ' );
	}

	function save() {
		if ( ! form ) return Promise.resolve();
		clearTimeout( saveT );
		if ( saving ) return saving;
		status( 'Saving…' );
		dirtyWhileSaving = false;
		saving = api( 'PUT', '/projects/' + C.project + '/data', { data: form.getData() } ).then( function ( p ) {
			P.errors = p.errors; P.valid = p.valid; P.state = p.state;
			showErrors( p.errors );
			clearSaveError();
			if ( dirtyWhileSaving ) {
				saving = null;
				return save();
			}
			dirty = false;
			var errCount = Array.isArray( p.errors ) ? p.errors.length : 0;
			status( errCount ? 'Saved (' + errCount + ' note' + ( errCount === 1 ? '' : 's' ) + ' to review)' : 'All changes saved' );
		}, function ( e ) {
			saving = null;
			status( 'Could not save: ' + e.message );
			throw e;
		} ).then( function ( res ) {
			saving = null;
			return res;
		} );
		return saving;
	}

	function submit() {
		save().then( function () {
			var c = form.counts(), direct = !! P.direct_publish;
			var prefix = ( P.errors && P.errors.length ) ? ( P.errors.length === 1 ? 'There is 1 review note above. ' : 'There are ' + P.errors.length + ' review notes above. ' ) : '';
			var actionMsg = direct
				? ( c.tracked - c.confirmed > 0 ? ( c.tracked - c.confirmed ) + ' values are not marked as checked yet. Publish anyway? Unchecked values are shown to visitors with an "unconfirmed" marker.' : 'Publish this project live on the site?' )
				: ( c.tracked - c.confirmed > 0 ? ( c.tracked - c.confirmed ) + ' values are not marked as checked yet. Submit anyway? Unchecked values are shown to visitors with an "unconfirmed" marker.' : 'Submit this project for review? You cannot edit it while it is being reviewed.' );
			var msg = prefix + actionMsg;
			var sims = ( ( form.getData() || {} ).subsystems || [] ).filter( function ( s ) { return s.sim && s.sim.template && s.sim.student_approved; } ).length;
			if ( sims ) msg += ' ' + sims + ' simulation' + ( sims > 1 ? 's are' : ' is' ) + ' marked as checked and will be shown to visitors; make sure you tried ' + ( sims > 1 ? 'them' : 'it' ) + '.';
			confirmBox( msg, function () {
				var revSel = ws.querySelector( '[data-uf-reviewer]' );
				var payload = revSel ? { reviewer_id: +revSel.value || 0 } : undefined;
				api( 'POST', '/projects/' + C.project + '/submit', payload ).then( function ( p ) { P = p; render(); window.scrollTo( { top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' } ); } ).catch( function ( e ) { showSaveError( e.message ); status( e.message ); } );
			}, direct ? 'Publish' : 'Submit' );
		} ).catch( function ( e ) { showSaveError( e.message ); } );
	}

	// In-page confirmation (no browser dialogs, with Escape + Tab focus trap).
	function confirmBox( msg, ok, yesLabel ) {
		var old = ws.querySelector( '.uf-confirm' );
		if ( old ) old.remove();
		var bar = ws.querySelector( '.uf-savebar' );
		var submitBtn = ws.querySelector( '[data-uf-submit]' );
		if ( submitBtn ) submitBtn.disabled = true;
		var msgId = 'uf-confirm-msg';
		var box = h( '<div class="uf-confirm" role="alertdialog" aria-modal="true" aria-labelledby="' + msgId + '" aria-live="assertive"><p id="' + msgId + '">' + esc( msg ) + '</p><p class="uf-actions"><button type="button" class="uf-btn" data-yes>' + esc( yesLabel || 'Submit' ) + '</button> <button type="button" class="uf-btn uf-btn--ghost" data-no>Keep editing</button></p></div>' );
		bar.parentNode.insertBefore( box, bar );
		var yesBtn = box.querySelector( '[data-yes]' );
		var noBtn = box.querySelector( '[data-no]' );
		function cleanup( restoreFocus ) {
			document.removeEventListener( 'keydown', onKey );
			if ( box.parentNode ) box.remove();
			if ( submitBtn ) submitBtn.disabled = false;
			if ( restoreFocus && submitBtn ) submitBtn.focus();
		}
		function onKey( e ) {
			if ( e.key === 'Escape' ) {
				e.preventDefault();
				cleanup( true );
			} else if ( e.key === 'Tab' ) {
				e.preventDefault();
				if ( document.activeElement === yesBtn ) noBtn.focus();
				else yesBtn.focus();
			}
		}
		document.addEventListener( 'keydown', onKey );
		if ( box.scrollIntoView ) box.scrollIntoView( { behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' } );
		yesBtn.focus();
		yesBtn.addEventListener( 'click', function () { cleanup( false ); ok(); } );
		noBtn.addEventListener( 'click', function () { cleanup( true ); } );
	}

	window.addEventListener( 'beforeunload', function ( e ) { if ( dirty ) { e.preventDefault(); e.returnValue = ''; } } );
	load().catch( function ( e ) { ws.innerHTML = '<div class="uf-alert uf-alert--error">' + esc( e.message ) + '</div>'; } );
} )();
