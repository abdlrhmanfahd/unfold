/**
 * Project page: the project's parts and their Break-it simulations first; the QCar 2 opens
 * on demand ("See it on the car") with the chosen part lit up.
 * Everything comes from the project file the server prints into <script type="application/json">.
 */
( function () {
	'use strict';
	const esc = s => String( s ?? '' ).replace( /[&<>"]/g, c => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } )[ c ] );
	const AI_PROVIDERS = [
		{ id: 'claude', label: 'Claude', url: 'https://claude.ai/new?q=' },
		{ id: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com/?q=' },
		{ id: 'perplexity', label: 'Perplexity', url: 'https://www.perplexity.ai/search/new?q=' },
		{ id: 'grok', label: 'Grok', url: 'https://grok.com/?q=' },
		{ id: 'copilot', label: 'Copilot', url: 'https://copilot.microsoft.com/?q=' },
	];
	const paperLink = w => w.doi || ( w.primary_location && w.primary_location.landing_page_url ) || w.id;
	function normalizeCrossref( items ) {
		return ( items || [] ).map( it => {
			const title = Array.isArray( it.title ) ? ( it.title[ 0 ] || '' ) : ( it.title || '' );
			const dp = it.published && Array.isArray( it.published[ 'date-parts' ] ) ? it.published[ 'date-parts' ][ 0 ] : null;
			const year = Array.isArray( dp ) ? ( dp[ 0 ] || null ) : null;
			const doiUrl = it.DOI ? ( 'https://doi.org/' + it.DOI ) : '';
			const landing = it.URL || doiUrl || '';
			const venueName = Array.isArray( it[ 'container-title' ] ) ? ( it[ 'container-title' ][ 0 ] || '' ) : '';
			const pdfLink = Array.isArray( it.link ) ? it.link.find( l => /pdf/i.test( l[ 'content-type' ] || '' ) ) : null;
			return {
				id: doiUrl || landing || title,
				doi: doiUrl,
				display_name: title,
				publication_year: year,
				cited_by_count: it[ 'is-referenced-by-count' ] || 0,
				primary_location: { source: { display_name: venueName }, landing_page_url: landing },
				open_access: { oa_url: pdfLink && pdfLink.URL ? pdfLink.URL : '' },
			};
		} ).filter( w => w.display_name );
	}
	function buildResearchPrompt( summary, papers, checkedSet, linkFn ) {
		const getLink = linkFn || paperLink;
		const picked = [];
		for ( let i = 0; i < ( papers || [] ).length; i++ ) {
			if ( ! checkedSet || checkedSet.has( i ) ) picked.push( papers[ i ] );
		}
		const paperBlock = picked.length
			? '\n\nRelated papers:\n' + picked.map( ( w, i ) => ( i + 1 ) + '. ' + w.display_name + ' (' + ( w.publication_year || 'n.d.' ) + ') ' + getLink( w ) ).join( '\n' )
			: '';
		return 'I am an instructor. One of my students did the engineering project below, and I want to develop the idea further: '
			+ 'what is new or missing compared with the published work, which papers I should read first and why, and two or three '
			+ 'stronger follow-up projects or research questions with the experiment for each.\n\n'
			+ summary + paperBlock;
	}
	function fetchPapers( q, fetchFn ) {
		const runFetch = fetchFn || ( ( url ) => fetch( url ) );
		const oaUrl = 'https://api.openalex.org/works?per-page=10&search=' + encodeURIComponent( q ) + '&select=id,doi,display_name,publication_year,cited_by_count,primary_location,open_access';
		const crUrl = 'https://api.crossref.org/works?rows=10&query=' + encodeURIComponent( q );
		return runFetch( oaUrl )
			.then( r => {
				if ( ! r.ok ) { const e = new Error( 'http' ); e.status = r.status; throw e; }
				return r.json();
			} )
			.then( j => ( { papers: j.results || [], source: 'openalex' } ) )
			.catch( oaErr => runFetch( crUrl )
				.then( r2 => {
					if ( ! r2.ok ) throw oaErr;
					return r2.json();
				} )
				.then( j2 => ( { papers: normalizeCrossref( ( j2.message && j2.message.items ) || [] ), source: 'crossref' } ) )
				.catch( () => { throw oaErr; } )
			);
	}
	window.UnfoldResearch = { AI_PROVIDERS, normalizeCrossref, buildResearchPrompt, fetchPapers };

	document.querySelectorAll( '[data-unfold-p2]' ).forEach( root => {
		const P = JSON.parse( root.querySelector( 'script[type="application/json"]' ).textContent );
		const HW = window.UnfoldQCar.HW;
		const grid = root.querySelector( '.ufp-parts' );
		const head = root.querySelector( '.ufp-head' );
		const detailsBox = document.getElementById( 'uf-details' );
		const carSheet = root.querySelector( '.ufp-car' ), stage = carSheet.querySelector( '.ufp-stage' ), flow = carSheet.querySelector( '.ufp-flow' ), info = carSheet.querySelector( '.ufp-info' );
		const simSheet = root.querySelector( '.ufp-sheet' ), simBody = simSheet.querySelector( '.ufp-sheet-body' ), simTitle = simSheet.querySelector( 'h2' );
		const reducedMotion = !!( window.matchMedia && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches );
		const typesetInline = el => {
			if ( ! el ) return;
			( function go( tries ) {
				if ( ! el.textContent || ! el.textContent.includes( '$' ) ) return;
				if ( window.renderMathInElement ) {
					window.renderMathInElement( el, { delimiters: [ { left: '$', right: '$', display: false } ], throwOnError: false, trust: false } );
				} else if ( tries < 40 ) {
					setTimeout( () => go( tries + 1 ), 150 );
				}
			}( 0 ) );
		};
		const usedHw = new Set( P.parts.flatMap( p => p.on ) );
		const playable = p => p.template && window.UnfoldTemplates.has( p.template );
		// Gate: publicly, Break it needs the owner's approval and a replay that matches the recorded data.
		// In the owner preview and instructor review it always shows, with the check result on the card.
		const checks = {};
		P.parts.forEach( p => { if ( playable( p ) ) { try { checks[ p.id ] = window.UnfoldTemplates.check( p.template, { inputs: p.inputs, streams: p.streams } ); } catch { checks[ p.id ] = { ok: false, text: 'The simulation could not run on this data.' }; } } } );
		const canPlay = p => playable( p ) && ( P.review || ( p.approved && checks[ p.id ].ok ) );
		const reviewNote = p => ! P.review || ! playable( p ) ? '' : `<p class="ufp-check ${ checks[ p.id ].ok ? 'is-ok' : 'is-bad' }">${ esc( checks[ p.id ].text ) }</p><p class="ufp-check ${ p.approved ? 'is-ok' : 'is-bad' }">${ p.approved ? 'Approved by the owner.' : 'Not approved yet: tick “Simulation checked” in the form.' }${ checks[ p.id ].ok ? '' : ' Visitors won’t see it until it matches.' }</p>`;
		const hwNames = p => p.on.map( id => HW[ id ] ? HW[ id ].name : id ).join( ' · ' );
		const figLabel = p => { const m = p.media || []; if ( ! m.length ) return ''; const v = m.every( x => x.type === 'video' ); return ( v ? 'Video' : 'Figure' ) + ( m.length > 1 ? 's (' + m.length + ')' : '' ); };
		let car = null, selected = null, stopSim = null, carFocus = null, simFocus = null;

		// AI check of the project against the instructor's brief: the number, and what it is made of.
		const VERDICT = { met: 'Done', partial: 'Partly', not_met: 'Not found' };
		const briefCard = b => `<details class="ufp-brief"><summary><b>${ esc( b.score ) }<small>/100</small></b><span>Match to the brief · checked by AI</span></summary>`
			+ '<ol class="ufp-brief-list">' + b.items.map( i => `<li class="is-${ esc( i.verdict ) }"><span class="ufp-verdict">${ VERDICT[ i.verdict ] || '' }</span><p>${ esc( i.text ) }</p>`
				+ ( i.evidence ? `<p class="ufp-ev">${ esc( i.evidence ) }${ i.where ? ' <i>(' + esc( i.where ) + ')</i>' : '' }</p>` : '' ) + '</li>' ).join( '' ) + '</ol>'
			+ ( b.briefs.length ? `<p class="ufp-brief-src">Checked against ${ b.briefs.map( esc ).join( ', ' ) }. Done = 1, partly = ½, not found = 0, by the weight the brief gives each item.</p>` : '' )
			+ '</details>';

		/*
		 * Instructors: papers on the same topic (OpenAlex, searched from the browser; nothing is stored),
		 * per-paper selection, AI chat redirect (Claude/ChatGPT/Perplexity/Grok/Copilot), and Copy prompt.
		 */
		function research( btn, box ) {
			let papers = [], loaded = false, providerId = 'claude', searchSeq = 0, retryTimer = 0, searching = false;
			const checked = new Set();
			const venue = w => ( w.primary_location && w.primary_location.source && w.primary_location.source.display_name ) || '';
			const safeUrl = u => ( typeof u === 'string' && /^https?:\/\//i.test( u.trim() ) ) ? u.trim() : '#';
			const currentProvider = () => AI_PROVIDERS.find( p => p.id === providerId ) || AI_PROVIDERS[ 0 ];
			const hintText = cur => `Opens ${ cur.label } with this project and ${ checked.size } selected ${ checked.size === 1 ? 'paper' : 'papers' }, or copy the prompt for any other AI.`;
			function copyText( text, done ) {
				if ( navigator.clipboard && navigator.clipboard.writeText ) {
					navigator.clipboard.writeText( text ).then( () => done( true ) ).catch( () => fallbackCopy( text, done ) );
					return;
				}
				fallbackCopy( text, done );
			}
			function fallbackCopy( text, done ) {
				const ta = document.createElement( 'textarea' );
				ta.value = text;
				ta.setAttribute( 'readonly', '' );
				ta.style.position = 'fixed';
				ta.style.opacity = '0';
				document.body.appendChild( ta );
				ta.select();
				let ok = false;
				try {
					ok = !! document.execCommand( 'copy' );
				} catch {
					// Clipboard access rejected by browser policy.
				}
				document.body.removeChild( ta );
				done( ok );
			}
			box.innerHTML = '<form class="ufp-res-q"><input type="search" value="" aria-label="Search topic"><button type="submit">Search</button></form><div class="ufp-res-results"></div>';
			const form = box.querySelector( 'form' );
			const searchIn = form.querySelector( 'input' );
			const searchBtn = form.querySelector( 'button[type="submit"]' );
			const resultsBox = box.querySelector( '.ufp-res-results' );
			form.addEventListener( 'submit', e => { e.preventDefault(); search( searchIn.value.trim() ); } );
			function draw( q, note ) {
				if ( searchIn.value !== q && document.activeElement !== searchIn ) searchIn.value = q;
				searchBtn.disabled = searching;
				searchBtn.textContent = searching ? 'Searching…' : 'Search';
				const cur = currentProvider();
				const allChecked = papers.length > 0 && checked.size === papers.length;
				resultsBox.innerHTML = ( note ? `<p class="ufp-res-note" role="status">${ esc( note ) }</p>` : '' )
					+ ( papers.length > 1 ? `<div style="margin:.6rem 0 0;display:flex;align-items:center;justify-content:space-between;gap:.5rem;font-size:12.5px;color:#566270"><span>${ checked.size } of ${ papers.length } selected</span><button type="button" class="ufp-copy-prompt" data-res-toggle-all>${ allChecked ? 'Clear all' : 'Select all' }</button></div>` : '' )
					+ ( papers.length ? '<ol class="ufp-res-list">' + papers.map( ( w, i ) => `<li><label class="ufp-res-item"><input type="checkbox" data-paper-idx="${ i }"${ checked.has( i ) ? ' checked' : '' }><div class="ufp-res-body"><a href="${ esc( safeUrl( paperLink( w ) ) ) }" target="_blank" rel="noopener">${ esc( w.display_name || '' ) }</a>`
						+ `<span>${ [ w.publication_year, venue( w ), ( w.cited_by_count || 0 ) + ' citations' ].filter( Boolean ).map( esc ).join( ' · ' ) }`
						+ ( w.open_access && w.open_access.oa_url && safeUrl( w.open_access.oa_url ) !== '#' ? ` · <a href="${ esc( safeUrl( w.open_access.oa_url ) ) }" target="_blank" rel="noopener">Free PDF</a>` : '' ) + '</span></div></label></li>' ).join( '' ) + '</ol>' : '' )
					+ ( papers.length ? `<div class="ufp-res-go"><select class="ufp-ai-pick" aria-label="AI provider">${ AI_PROVIDERS.map( p => `<option value="${ esc( p.id ) }"${ p.id === providerId ? ' selected' : '' }>${ esc( p.label ) }</option>` ).join( '' ) }</select>`
						+ `<button type="button" class="ufp-claude">Develop with ${ esc( cur.label ) }</button>`
						+ '<button type="button" class="ufp-copy-prompt">Copy prompt</button>'
						+ `<small class="ufp-res-hint">${ esc( hintText( cur ) ) }</small></div>` : '' );
				const toggleAllBtn = resultsBox.querySelector( '[data-res-toggle-all]' );
				if ( toggleAllBtn ) {
					toggleAllBtn.addEventListener( 'click', () => {
						if ( checked.size === papers.length ) checked.clear();
						else { for ( let i = 0; i < papers.length; i++ ) checked.add( i ); }
						draw( searchIn.value.trim() || q, note );
					} );
				}
				const go = resultsBox.querySelector( '.ufp-claude' );
				const sel = resultsBox.querySelector( '.ufp-ai-pick' );
				const copyBtn = resultsBox.querySelector( '.ufp-copy-prompt:not([data-res-toggle-all])' );
				const hintEl = resultsBox.querySelector( '.ufp-res-hint' );
				const countSpan = toggleAllBtn ? toggleAllBtn.previousElementSibling : null;
				resultsBox.querySelectorAll( '[data-paper-idx]' ).forEach( cb => cb.addEventListener( 'change', () => {
					const idx = parseInt( cb.dataset.paperIdx, 10 );
					if ( cb.checked ) checked.add( idx );
					else checked.delete( idx );
					if ( hintEl ) hintEl.textContent = hintText( currentProvider() );
					if ( countSpan ) countSpan.textContent = checked.size + ' of ' + papers.length + ' selected';
					if ( toggleAllBtn ) toggleAllBtn.textContent = checked.size === papers.length ? 'Clear all' : 'Select all';
				} ) );
				if ( sel ) {
					sel.addEventListener( 'change', () => {
						providerId = sel.value;
						const next = currentProvider();
						if ( go ) go.textContent = 'Develop with ' + next.label;
						if ( hintEl ) hintEl.textContent = hintText( next );
					} );
				}
				if ( go ) {
					go.addEventListener( 'click', () => window.open( currentProvider().url + encodeURIComponent( prompt() ), '_blank', 'noopener' ) );
				}
				if ( copyBtn ) {
					copyBtn.addEventListener( 'click', () => {
						copyText( prompt(), ok => {
							copyBtn.textContent = ok ? 'Copied!' : 'Copy failed';
							setTimeout( () => { copyBtn.textContent = 'Copy prompt'; }, 2000 );
						} );
					} );
				}
			}
			function search( q, retried ) {
				if ( ! q ) return;
				clearTimeout( retryTimer );
				const seq = ++searchSeq;
				searching = true;
				draw( q, 'Searching…' );
				fetchPapers( q, window.fetch )
					.then( res => {
						if ( seq !== searchSeq ) return;
						searching = false;
						papers = res.papers || [];
						checked.clear();
						for ( let i = 0; i < papers.length; i++ ) checked.add( i );
						const note = ! papers.length ? 'Nothing found. Try other words.'
							: ( res.source === 'crossref' ? 'Loaded via Crossref while OpenAlex is temporarily busy.' : '' );
						draw( q, note );
					} )
					.catch( e => {
						if ( seq !== searchSeq ) return;
						// a dropped connection or a busy moment usually clears in a second or two: try once more by itself
						if ( ! retried ) {
							retryTimer = setTimeout( () => { if ( seq === searchSeq ) search( q, true ); }, 2000 );
							return;
						}
						searching = false;
						draw( q, e.status === 429 ? 'The research database is busy (too many searches from this network today). Try again later.'
							: e.status ? 'The research database answered with an error (' + e.status + '). Try again in a minute.'
							: 'Could not reach the research database. Check the internet connection, then press Search.' );
					} );
			}
			function prompt() {
				return buildResearchPrompt( P.research.summary, papers, checked, paperLink );
			}
			btn.addEventListener( 'click', () => {
				const open = box.hidden;
				box.hidden = ! open; btn.setAttribute( 'aria-expanded', open ? 'true' : 'false' );
				if ( open && ! loaded ) { loaded = true; searchIn.value = P.research.query; search( P.research.query ); }
			} );
		}

		/* ---------- head + part cards ---------- */
		const h = P.headline;
		head.innerHTML = `<h1 class="ufp-q">${ esc( P.question || P.title ) }</h1>`
			+ ( P.question ? `<p class="ufp-title">${ esc( P.title ) }</p>` : '' )
			+ ( P.summary ? `<p class="ufp-desc">${ esc( P.summary ) }</p>` : '' )
			+ ( h || P.brief ? '<div class="ufp-scores">' : '' )
			+ ( h ? `<div class="ufp-result"><b>${ h.before !== null ? esc( h.before ) + ' <span class="ufp-arr">→</span> ' : '' }<em>${ esc( h.after ) }</em> <small>${ esc( h.unit ) }</small></b><span>${ esc( h.label ) }</span></div>` : '' )
			+ ( P.brief ? briefCard( P.brief ) : '' )
			+ ( h || P.brief ? '</div>' : '' )
			+ ( P.credit ? `<p class="ufp-credit">${ esc( P.credit ) }</p>` : '' )
			+ '<div class="ufp-headbtns"><button type="button" class="ufp-carbtn" data-car>See it on the car</button>'
			+ ( P.research ? '<button type="button" class="ufp-resbtn" data-research aria-expanded="false">Related research</button>' : '' ) + '</div>'
			+ ( P.research ? '<section class="ufp-research" hidden aria-label="Related research"></section>' : '' );
		head.querySelector( '[data-car]' ).addEventListener( 'click', () => openCar( null ) );
		if ( P.research ) research( head.querySelector( '[data-research]' ), head.querySelector( '.ufp-research' ) );
		typesetInline( head.querySelector( '.ufp-q' ) );
		typesetInline( head.querySelector( '.ufp-desc' ) );

		grid.innerHTML = P.parts.map( p => `
			<article class="ufp-card${ canPlay( p ) ? ' is-play' : '' }">
				<h3>${ esc( p.name ) }</h3>
				<p>${ esc( p.plain ) }</p>
				${ p.on.length ? `<p class="ufp-hw">${ esc( hwNames( p ) ) }</p>` : '' }
				${ reviewNote( p ) }
				<div class="ufp-actions">
					${ canPlay( p ) ? `<button type="button" class="ufp-break" data-sim="${ esc( p.id ) }"><span class="ufp-ic" aria-hidden="true"></span>Break it</button>` : '' }
					${ p.on.length ? `<button type="button" class="ufp-oncar" data-on="${ esc( p.id ) }">On the car</button>` : '' }
					${ figLabel( p ) ? `<button type="button" class="ufp-figbtn" data-fig="${ esc( p.id ) }" aria-label="${ esc( figLabel( p ) ) }" title="${ esc( figLabel( p ) ) }"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m4 17 5-5 4 4 3-3 4 4"/></svg>${ ( p.media || [] ).length > 1 ? `<span>${ p.media.length }</span>` : '' }</button>` : '' }
				</div>
			</article>` ).join( '' );
		typesetInline( grid );
		grid.querySelectorAll( '[data-sim]' ).forEach( b => b.addEventListener( 'click', () => openSim( part( b.dataset.sim ) ) ) );
		grid.querySelectorAll( '[data-on]' ).forEach( b => b.addEventListener( 'click', () => openCar( b.dataset.on ) ) );
		grid.querySelectorAll( '[data-fig]' ).forEach( b => b.addEventListener( 'click', () => openFigures( part( b.dataset.fig ) ) ) );

		/* ---------- figures and videos, full size ---------- */
		const lbTitleId = 'ufp-lb-title-' + Math.random().toString( 36 ).slice( 2, 8 );
		const box = document.createElement( 'div' );
		box.className = 'ufp-lightbox'; box.hidden = true; box.setAttribute( 'role', 'dialog' ); box.setAttribute( 'aria-modal', 'true' ); box.setAttribute( 'aria-labelledby', lbTitleId );
		box.innerHTML = `<div class="ufp-lb-in"><div class="ufp-lb-head"><h2 id="${ lbTitleId }"></h2><button type="button" class="ufp-close">Close</button></div><div class="ufp-lb-body"></div><div class="ufp-lb-nav"><button type="button" class="ufp-oncar" data-step="-1">← Previous</button><span></span><button type="button" class="ufp-oncar" data-step="1">Next →</button></div></div>`;
		root.appendChild( box );
		let figs = [], figAt = 0, figFocus = null;
		const subHeading = root.querySelector( '#ufp-parts-h' );
		function syncInert() {
			const anyOpen = ! box.hidden || ! simSheet.hidden || ! carSheet.hidden;
			[ head, subHeading, grid, detailsBox ].forEach( el => { if ( el ) el.inert = anyOpen; } );
			carSheet.inert = ! carSheet.hidden && ( ! box.hidden || ! simSheet.hidden );
			simSheet.inert = ! simSheet.hidden && ! box.hidden;
		}
		function activeModal() {
			if ( ! box.hidden ) return box;
			if ( ! simSheet.hidden ) return simSheet;
			if ( ! carSheet.hidden ) return carSheet;
			return null;
		}
		function trapFocus( modal, e ) {
			const nodes = Array.from( modal.querySelectorAll( 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])' ) )
				.filter( el => ! el.disabled && ! el.hidden && el.tabIndex !== -1 && ( el.offsetParent !== null || el === document.activeElement ) );
			if ( ! nodes.length ) return;
			const first = nodes[ 0 ], last = nodes[ nodes.length - 1 ];
			if ( e.shiftKey && ( document.activeElement === first || ! modal.contains( document.activeElement ) ) ) {
				e.preventDefault(); last.focus();
			} else if ( ! e.shiftKey && ( document.activeElement === last || ! modal.contains( document.activeElement ) ) ) {
				e.preventDefault(); first.focus();
			}
		}
		function guardBackdrop( el, closeFn ) {
			let downOnSelf = false;
			el.addEventListener( 'pointerdown', e => { downOnSelf = e.target === el; } );
			el.addEventListener( 'click', e => { if ( downOnSelf && e.target === el ) closeFn(); downOnSelf = false; } );
		}
		function showFig() {
			const m = figs[ figAt ];
			box.querySelector( '.ufp-lb-body' ).innerHTML = ( m.type === 'video'
				? `<video controls${ reducedMotion ? '' : ' autoplay' } playsinline src="${ esc( m.full ) }"></video>`
				: `<img src="${ esc( m.full ) }" alt="${ esc( m.caption ) }">` ) + ( m.caption ? `<p>${ esc( m.caption ) }</p>` : '' );
			const nav = box.querySelector( '.ufp-lb-nav' ); nav.hidden = figs.length < 2;
			nav.querySelector( 'span' ).textContent = ( figAt + 1 ) + ' / ' + figs.length;
		}
		function openFigures( p ) {
			if ( ! p || ! ( p.media || [] ).length ) return;
			figFocus = document.activeElement; figs = p.media; figAt = 0;
			box.querySelector( 'h2' ).textContent = p.name; box.hidden = false; document.documentElement.classList.add( 'ufp-locked' );
			syncInert(); showFig(); box.querySelector( '.ufp-close' ).focus();
		}
		function closeFigures() {
			box.hidden = true; box.querySelector( '.ufp-lb-body' ).innerHTML = '';
			if ( simSheet.hidden && carSheet.hidden ) document.documentElement.classList.remove( 'ufp-locked' );
			syncInert(); figFocus?.focus?.(); figFocus = null;
		}
		box.querySelector( '.ufp-close' ).addEventListener( 'click', closeFigures );
		guardBackdrop( box, closeFigures );
		box.querySelectorAll( '[data-step]' ).forEach( b => b.addEventListener( 'click', () => { figAt = ( figAt + +b.dataset.step + figs.length ) % figs.length; showFig(); } ) );
		const part = id => P.parts.find( x => x.id === id );

		/* ---------- the car (mounted the first time it opens) ---------- */
		const feeds = new Set( P.flows.map( f => f.from + '>' + f.to ) );
		P.parts.forEach( ( p, i ) => {
			if ( i && feeds.has( P.parts[ i - 1 ].id + '>' + p.id ) ) { const a = document.createElement( 'span' ); a.className = 'ufp-arrow'; a.textContent = '→'; a.setAttribute( 'aria-hidden', 'true' ); flow.appendChild( a ); }
			const b = document.createElement( 'button' );
			b.type = 'button'; b.className = 'ufp-chip'; b.dataset.id = p.id; b.textContent = p.name;
			b.addEventListener( 'click', () => toggle( p.id ) );
			flow.appendChild( b );
		} );
		const cssEsc = v => ( typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ) ? CSS.escape( v ) : String( v ).replace( /["\\]/g, '\\$&' );
		function mark() { flow.querySelectorAll( '.ufp-chip' ).forEach( c => { const on = !! selected && c.dataset.id === selected.id; c.classList.toggle( 'is-on', on ); c.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); }
		function showInfo( html ) { info.innerHTML = html; info.hidden = ! html; typesetInline( info ); const b = info.querySelector( '[data-sim]' ); if ( b ) b.addEventListener( 'click', () => openSim( part( b.dataset.sim ) ) ); }
		function toggle( id ) {
			if ( selected && selected.id === id ) { selected = null; car.clear(); mark(); showInfo( '' ); return; }
			const p = part( id );
			if ( ! p ) return;
			selected = p; mark();
			car.focus( p.on, flow.querySelector( `.ufp-chip[data-id="${ cssEsc( id ) }"]` ) );
			showInfo( `<h3>${ esc( p.name ) }</h3><p>${ esc( p.plain ) }</p>` + ( canPlay( p ) ? `<button type="button" class="ufp-break" data-sim="${ esc( p.id ) }"><span class="ufp-ic" aria-hidden="true"></span>Break it</button>` : '' ) );
		}
		function onPick( id ) {
			selected = null; mark();
			if ( ! id ) { showInfo( '' ); return; }
			const users = P.parts.filter( p => p.on.includes( id ) );
			showInfo( `<h3>${ esc( HW[ id ].name ) }</h3><p>${ esc( HW[ id ].plain ) }</p>` + ( usedHw.has( id ) ? `<p class="ufp-hw">${ esc( users.map( u => u.name ).join( ' · ' ) ) }</p>` : '<p class="ufp-hw">Not used in this project.</p>' ) );
		}
		function openCar( id ) {
			if ( carSheet.hidden ) carFocus = document.activeElement;
			carSheet.hidden = false; document.documentElement.classList.add( 'ufp-locked' );
			if ( ! car ) car = window.UnfoldQCar.mount( stage, { used: [ ...usedHw ], onPick } );
			else if ( car.resume ) car.resume();
			selected = null; car.clear(); mark(); showInfo( '' );
			syncInert();
			if ( id ) requestAnimationFrame( () => toggle( id ) );
			carSheet.querySelector( '.ufp-close' ).focus();
		}
		function closeCar() { carSheet.hidden = true; if ( car && car.pause ) car.pause(); document.documentElement.classList.remove( 'ufp-locked' ); syncInert(); carFocus?.focus?.(); carFocus = null; }
		carSheet.querySelector( '.ufp-close' ).addEventListener( 'click', closeCar );

		/* ---------- Break it ---------- */
		function openSim( p ) {
			if ( ! p ) return;
			if ( stopSim ) { stopSim(); stopSim = null; }
			if ( simSheet.hidden ) simFocus = document.activeElement;
			simTitle.textContent = p.name; simSheet.hidden = false; simBody.innerHTML = '';
			document.documentElement.classList.add( 'ufp-locked' );
			stopSim = window.UnfoldTemplates.mount( simBody, p.template, { inputs: p.inputs, streams: p.streams } );
			syncInert();
			simSheet.querySelector( '.ufp-close' ).focus();
			if ( window.UnfoldTrack ) window.UnfoldTrack( 'sim' );
		}
		function closeSim() {
			simSheet.hidden = true; if ( stopSim ) stopSim(); stopSim = null; simBody.innerHTML = '';
			if ( carSheet.hidden ) document.documentElement.classList.remove( 'ufp-locked' );
			syncInert(); simFocus?.focus?.(); simFocus = null;
		}
		simSheet.querySelector( '.ufp-close' ).addEventListener( 'click', closeSim );
		guardBackdrop( simSheet, closeSim );
		document.addEventListener( 'keydown', e => {
			if ( e.key === 'Tab' ) {
				const modal = activeModal();
				if ( modal ) trapFocus( modal, e );
				return;
			}
			if ( e.key !== 'Escape' ) return;
			if ( ! box.hidden ) closeFigures(); else if ( ! simSheet.hidden ) closeSim(); else if ( ! carSheet.hidden ) closeCar();
		} );
	} );

	// "All details": kept laid out while folded so diagrams and plots inside draw at full size.
	document.querySelectorAll( '.uf-p2-details' ).forEach( box => {
		const btn = box.querySelector( '.ufp-details-btn' ), body = box.querySelector( '.uf-p2-inner' );
		const set = open => { box.classList.toggle( 'is-folded', ! open ); btn.setAttribute( 'aria-expanded', open ? 'true' : 'false' ); body.inert = ! open; };
		btn.addEventListener( 'click', () => set( box.classList.contains( 'is-folded' ) ) );
		let openOnLoad = false;
		if ( location.hash && location.hash !== '#uf-details' ) {
			try {
				const id = decodeURIComponent( location.hash.slice( 1 ) );
				const target = id ? document.getElementById( id ) : null;
				if ( target && body.contains( target ) ) openOnLoad = true;
			} catch {}
		}
		set( openOnLoad );
	} );
} )();
