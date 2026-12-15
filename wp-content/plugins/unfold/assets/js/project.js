/**
 * Unfold project page: subsystem tabs, auto-generated block diagram (Mermaid),
 * LaTeX equations (KaTeX), sandboxed simulation sizing, and CSV plots (Plotly).
 * The page is fully readable without this script; it only enhances it.
 */
( function () {
	'use strict';

	function parseCSV( text ) {
		var rows = [], row = [], cur = '', inQ = false;
		var s = String( text == null ? '' : text );
		for ( var i = 0; i < s.length; i++ ) {
			var ch = s[ i ];
			if ( inQ ) {
				if ( ch === '"' ) {
					if ( s[ i + 1 ] === '"' ) { cur += '"'; i++; }
					else inQ = false;
				} else {
					cur += ch;
				}
			} else if ( ch === '"' ) {
				inQ = true;
			} else if ( ch === ',' ) {
				row.push( cur ); cur = '';
			} else if ( ch === '\r' ) {
				if ( s[ i + 1 ] === '\n' ) i++;
				row.push( cur ); rows.push( row ); row = []; cur = '';
			} else if ( ch === '\n' ) {
				row.push( cur ); rows.push( row ); row = []; cur = '';
			} else {
				cur += ch;
			}
		}
		if ( cur !== '' || row.length ) { row.push( cur ); rows.push( row ); }
		rows = rows.filter( function ( r ) { return r.some( function ( c ) { return c.trim() !== ''; } ); } );
		if ( ! rows.length ) return { head: [], raw: [], num: [] };
		var head = rows.shift().map( function ( h ) { return h.trim(); } );
		var raw = head.map( function () { return []; } );
		var num = head.map( function () { return []; } );
		rows.forEach( function ( r ) {
			for ( var j = 0; j < raw.length; j++ ) {
				var cell = ( r[ j ] == null ? '' : r[ j ] ).trim();
				raw[ j ].push( cell );
				num[ j ].push( cell === '' ? NaN : Number( cell ) );
			}
		} );
		return { head: head, raw: raw, num: num };
	}

	function isNumericCol( col ) {
		var nonEmpty = 0, finite = 0;
		for ( var i = 0; i < col.raw.length; i++ ) {
			if ( col.raw[ i ] !== '' ) {
				nonEmpty++;
				if ( Number.isFinite( col.num[ i ] ) ) finite++;
			}
		}
		return nonEmpty > 0 && finite * 2 >= nonEmpty;
	}

	function isMonotonic( nums ) {
		var pairs = 0, inc = 0, prev = null;
		for ( var i = 0; i < nums.length; i++ ) {
			if ( ! Number.isFinite( nums[ i ] ) ) continue;
			if ( prev !== null ) {
				pairs++;
				if ( nums[ i ] >= prev ) inc++;
			}
			prev = nums[ i ];
		}
		return pairs === 0 || inc / pairs >= 0.9;
	}

	function buildPlotSpec( txt, declared, units, widthPx ) {
		var d = parseCSV( txt );
		var uMap = units || {};
		var dec = Array.isArray( declared ) ? declared : [];
		var lab = function ( n ) { return uMap[ n ] ? n + ' [' + uMap[ n ] + ']' : n; };
		var allIdx = [];
		for ( var k = 0; k < d.head.length; k++ ) allIdx.push( k );
		var idx = dec.length >= 2
			? dec.map( function ( n ) { return d.head.indexOf( n ); } ).filter( function ( i ) { return i >= 0; } )
			: allIdx;
		if ( idx.length < 2 ) {
			throw new Error( 'declared columns not found in file' );
		}
		var xi = idx[ 0 ];
		var xNumeric = isNumericCol( { raw: d.raw[ xi ], num: d.num[ xi ] } );
		var xVals = xNumeric ? d.num[ xi ] : d.raw[ xi ];
		var yCols = idx.slice( 1 ).filter( function ( colIdx ) {
			return d.num[ colIdx ].some( Number.isFinite );
		} );
		if ( ! yCols.length ) {
			yCols = allIdx.filter( function ( colIdx ) {
				return colIdx !== xi && d.num[ colIdx ].some( Number.isFinite );
			} ).slice( 0, 3 );
		}
		if ( ! yCols.length ) {
			throw new Error( 'no numeric y columns in file' );
		}
		var traceOpts = ! xNumeric
			? { mode: 'lines+markers', marker: { size: 5 }, line: { width: 1.6 } }
			: ( isMonotonic( d.num[ xi ] )
				? { mode: 'lines', line: { width: 1.6 } }
				: { mode: 'markers', marker: { size: 5, opacity: 0.8 } } );
		var traces = yCols.map( function ( i ) {
			var tr = { x: xVals, y: d.num[ i ], name: lab( d.head[ i ] ), type: 'scatter', mode: traceOpts.mode };
			if ( traceOpts.line ) tr.line = traceOpts.line;
			if ( traceOpts.marker ) tr.marker = traceOpts.marker;
			return tr;
		} );
		var maxLegendChars = traces.reduce( function ( m, t ) { return Math.max( m, String( t.name || '' ).length ); }, 0 );
		var narrow = ( widthPx && widthPx < 520 ) || maxLegendChars > 28;
		var topMargin = traces.length <= 1 ? 20 : ( narrow ? ( 28 + traces.length * 22 ) : ( traces.length > 2 ? 78 : 58 ) );
		var sharedUnit = '';
		if ( traces.length > 1 ) {
			var firstUnit = uMap[ d.head[ yCols[ 0 ] ] ] || '';
			if ( firstUnit && yCols.every( function ( ci ) { return uMap[ d.head[ ci ] ] === firstUnit; } ) ) {
				sharedUnit = '[' + firstUnit + ']';
			}
		}
		var axisBase = { gridcolor: '#E6EBEF', zerolinecolor: '#CBD5E1', zerolinewidth: 1, tickfont: { color: '#566270', size: 11 } };
		var layout = {
			colorway: [ '#087567', '#D9480F', '#5B5BD6', '#B54708', '#0E7490', '#7A2E8E' ],
			height: narrow ? 280 : 340,
			margin: { l: 58, r: 18, t: topMargin, b: 56 },
			showlegend: traces.length > 1,
			xaxis: Object.assign( { title: { text: lab( d.head[ xi ] ), standoff: 10 }, automargin: true, showline: true, linecolor: '#C5CED8' }, axisBase ),
			yaxis: traces.length === 1
				? ( xNumeric && uMap[ d.head[ xi ] ] && uMap[ d.head[ xi ] ] === uMap[ d.head[ yCols[ 0 ] ] ] && uMap[ d.head[ xi ] ] !== 's'
					? Object.assign( { title: { text: traces[ 0 ].name }, scaleanchor: 'x', scaleratio: 1, automargin: true }, axisBase )
					: Object.assign( { title: { text: traces[ 0 ].name }, automargin: true }, axisBase ) )
				: Object.assign( { automargin: true }, sharedUnit ? { title: { text: sharedUnit } } : {}, axisBase ),
			legend: { orientation: 'h', x: 0, y: 1.04, yanchor: 'bottom', xanchor: 'left', entrywidth: narrow ? 0.98 : 0.48, entrywidthmode: 'fraction', font: { size: narrow ? 10.5 : 11 } },
			font: { family: 'inherit', size: 12, color: '#0F1720' },
			paper_bgcolor: 'rgba(0,0,0,0)',
			plot_bgcolor: 'rgba(0,0,0,0)',
		};
		return { traces: traces, layout: layout };
	}

	window.UnfoldCsvPlot = { parseCSV: parseCSV, isNumericCol: isNumericCol, isMonotonic: isMonotonic, buildPlotSpec: buildPlotSpec };

	var root = document.querySelector( '[data-unfold-project]' );
	if ( ! root ) {
		return;
	}
	var scrollBehavior = function () {
		return ( window.matchMedia && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches ) ? 'auto' : 'smooth';
	};
	var isRtl = function () {
		return document.dir === 'rtl' || ( window.getComputedStyle && window.getComputedStyle( root ).direction === 'rtl' );
	};

	/* ------------------------------------------------------------------
	 * Subsystem tabs
	 * ---------------------------------------------------------------- */
	var tabs = Array.prototype.slice.call( root.querySelectorAll( '[data-uf-tab]' ) );
	root.classList.add( 'uf-js' );

	function activate( id, focus ) {
		var found = false;
		tabs.forEach( function ( t ) {
			var on = t.getAttribute( 'data-uf-tab' ) === id;
			found = found || on;
			t.setAttribute( 'aria-selected', on ? 'true' : 'false' );
			t.tabIndex = on ? 0 : -1;
			var panel = document.getElementById( 'sub-' + t.getAttribute( 'data-uf-tab' ) );
			if ( panel ) {
				panel.classList.toggle( 'is-active', on );
				panel.hidden = ! on;
			}
			if ( on && focus ) {
				t.focus();
			}
		} );
		if ( found ) {
			currentId = id;
			markNode();
		}
		return found;
	}

	var currentId = null;
	function markNode() {
		root.querySelectorAll( '.uf-diagram .uf-node' ).forEach( function ( g ) {
			g.classList.toggle( 'is-current', g.getAttribute( 'data-sid' ) === currentId );
		} );
	}

	// Highlight the active section cleanly from scroll position (no observer lag on tall sections).
	var tocLinks = Array.prototype.slice.call( root.querySelectorAll( '.uf-toc a' ) );
	if ( tocLinks.length ) {
		var tocBar = root.querySelector( '.uf-toc' );
		var tocList = tocBar ? tocBar.querySelector( 'ul' ) : null;
		var lastActive = null;
		var tocSections = tocLinks.map( function ( a ) {
			return { a: a, el: document.getElementById( a.getAttribute( 'href' ).slice( 1 ) ) };
		} ).filter( function ( it ) { return !! it.el; } );
		var spyTick = false;
		function updateSpy() {
			spyTick = false;
			if ( ! tocSections.length ) return;
			var offset = ( tocBar ? tocBar.offsetHeight : 48 ) + 40;
			var active = tocSections[ 0 ].el.id;
			var atBottom = ( window.innerHeight + window.scrollY ) >= ( document.documentElement.scrollHeight - 40 );
			if ( atBottom ) {
				active = tocSections[ tocSections.length - 1 ].el.id;
			} else {
				tocSections.forEach( function ( it ) {
					if ( it.el.getBoundingClientRect().top <= offset ) active = it.el.id;
				} );
			}
			tocLinks.forEach( function ( a ) {
				var on = a.getAttribute( 'href' ).slice( 1 ) === active;
				a.classList.toggle( 'is-active', on );
				if ( on && active !== lastActive && tocList && tocList.scrollWidth > tocList.clientWidth ) {
					if ( a.scrollIntoView ) a.scrollIntoView( { inline: 'nearest', block: 'nearest', behavior: scrollBehavior() } );
					else tocList.scrollTo( { left: Math.max( 0, a.offsetLeft - 16 ), behavior: scrollBehavior() } );
				}
			} );
			lastActive = active;
		}
		window.addEventListener( 'scroll', function () {
			if ( ! spyTick ) { spyTick = true; requestAnimationFrame( updateSpy ); }
		}, { passive: true } );
		tocLinks.forEach( function ( a ) {
			a.addEventListener( 'click', function () {
				var target = a.getAttribute( 'href' ).slice( 1 );
				tocLinks.forEach( function ( l ) { l.classList.toggle( 'is-active', l.getAttribute( 'href' ).slice( 1 ) === target ); } );
			} );
		} );
		updateSpy();
	}

	tabs.forEach( function ( t, i ) {
		t.tabIndex = i === 0 ? 0 : -1;
		t.addEventListener( 'click', function () {
			activate( t.getAttribute( 'data-uf-tab' ) );
			history.replaceState( null, '', '#sub-' + t.getAttribute( 'data-uf-tab' ) );
		} );
		t.addEventListener( 'keydown', function ( e ) {
			var k = e.key, j = i;
			if ( k === 'ArrowRight' ) j = ( i + 1 ) % tabs.length;
			else if ( k === 'ArrowLeft' ) j = ( i - 1 + tabs.length ) % tabs.length;
			else if ( k === 'Home' ) j = 0;
			else if ( k === 'End' ) j = tabs.length - 1;
			else return;
			e.preventDefault();
			activate( tabs[ j ].getAttribute( 'data-uf-tab' ), true );
		} );
	} );
	if ( tabs.length ) {
		activate( tabs[ 0 ].getAttribute( 'data-uf-tab' ) );
	}

	function openSubsystem( id ) {
		if ( activate( id ) ) {
			var section = document.getElementById( 'uf-subsystems' );
			if ( section ) section.scrollIntoView( { behavior: scrollBehavior(), block: 'start' } );
			history.replaceState( null, '', '#sub-' + id );
		}
	}

	root.addEventListener( 'click', function ( e ) {
		var a = e.target.closest( '[data-uf-open]' );
		if ( a ) {
			e.preventDefault();
			openSubsystem( a.getAttribute( 'data-uf-open' ) );
		}
	} );

	var hash = '';
	try { hash = decodeURIComponent( location.hash || '' ); } catch { hash = ''; }
	if ( hash.indexOf( '#sub-' ) === 0 ) {
		var hid = hash.slice( 5 );
		if ( activate( hid ) ) {
			setTimeout( function () {
				var targetEl = document.getElementById( 'sub-' + hid );
				if ( targetEl ) targetEl.scrollIntoView( { block: 'start' } );
			}, 50 );
		}
	}

	/* ------------------------------------------------------------------
	 * Equations (block + inline $...$)
	 * ---------------------------------------------------------------- */
	if ( window.katex ) {
		root.querySelectorAll( '.uf-eq[data-latex]' ).forEach( function ( el ) {
			try {
				window.katex.render( el.getAttribute( 'data-latex' ), el, {
					displayMode: true,
					throwOnError: false,
					trust: false,
					strict: 'ignore',
					output: 'htmlAndMathml',
				} );
				el.classList.add( 'is-rendered' );
			} catch {
				/* Leave the raw LaTeX visible. */
			}
		} );
	}
	( function typesetInline( tries ) {
		if ( window.renderMathInElement ) {
			window.renderMathInElement( root, {
				delimiters: [ { left: '$', right: '$', display: false } ],
				ignoredClasses: [ 'uf-eq', 'uf-plot', 'uf-diagram' ],
				throwOnError: false,
				trust: false,
			} );
		} else if ( tries < 30 ) {
			setTimeout( function () { typesetInline( tries + 1 ); }, 150 );
		}
	}( 0 ) );

	/* ------------------------------------------------------------------
	 * Touch & keyboard provenance disclosure (.uf-val[data-uf-tip])
	 * ---------------------------------------------------------------- */
	var activeTipTrigger = null;
	var tipPop = null;
	function closeTip() {
		if ( tipPop ) { tipPop.remove(); tipPop = null; }
		if ( activeTipTrigger ) { activeTipTrigger.setAttribute( 'aria-expanded', 'false' ); activeTipTrigger = null; }
	}
	function toggleTip( trigger ) {
		if ( activeTipTrigger === trigger ) { closeTip(); return; }
		closeTip();
		var msg = trigger.getAttribute( 'data-uf-tip' ) || trigger.getAttribute( 'title' );
		if ( ! msg ) return;
		activeTipTrigger = trigger;
		trigger.setAttribute( 'aria-expanded', 'true' );
		tipPop = document.createElement( 'div' );
		tipPop.className = 'uf-tip-pop';
		tipPop.setAttribute( 'role', 'status' );
		tipPop.style.cssText = 'position:fixed;z-index:100005;max-width:min(320px,calc(100vw - 24px));background:#0F1720;color:#fff;font-size:13px;line-height:1.45;padding:8px 12px;border-radius:10px;box-shadow:0 8px 24px rgba(15,23,32,.22);';
		tipPop.textContent = msg;
		document.body.appendChild( tipPop );
		var r = trigger.getBoundingClientRect();
		var pr = tipPop.getBoundingClientRect();
		var left = Math.max( 12, Math.min( window.innerWidth - pr.width - 12, r.left ) );
		var top = r.bottom + 6 + pr.height > window.innerHeight ? Math.max( 12, r.top - pr.height - 6 ) : r.bottom + 6;
		tipPop.style.left = left + 'px';
		tipPop.style.top = top + 'px';
	}
	root.addEventListener( 'click', function ( e ) {
		var tr = e.target.closest( '.uf-val[data-uf-tip]' );
		if ( tr ) { e.stopPropagation(); toggleTip( tr ); }
	} );
	root.addEventListener( 'keydown', function ( e ) {
		var tr = e.target.closest( '.uf-val[data-uf-tip]' );
		if ( tr && ( e.key === 'Enter' || e.key === ' ' ) ) { e.preventDefault(); toggleTip( tr ); }
	} );
	document.addEventListener( 'click', function ( e ) {
		if ( tipPop && ! tipPop.contains( e.target ) && ( ! activeTipTrigger || ! activeTipTrigger.contains( e.target ) ) ) closeTip();
	} );
	document.addEventListener( 'keydown', function ( e ) {
		if ( e.key === 'Escape' && tipPop ) closeTip();
	} );

	/* ------------------------------------------------------------------
	 * Evidence figures lightbox ([data-uf-lightbox])
	 * ---------------------------------------------------------------- */
	var lbLinks = Array.prototype.slice.call( root.querySelectorAll( '[data-uf-lightbox]' ) );
	if ( lbLinks.length ) {
		var lbTitleId = 'uf-lb-title-' + Math.random().toString( 36 ).slice( 2, 8 );
		var lb = document.createElement( 'div' );
		lb.className = 'ufp-lightbox';
		lb.hidden = true;
		lb.setAttribute( 'role', 'dialog' );
		lb.setAttribute( 'aria-modal', 'true' );
		lb.setAttribute( 'aria-labelledby', lbTitleId );
		lb.style.cssText = 'position:fixed;inset:0;z-index:100020;background:rgba(15,23,32,.72);display:flex;align-items:center;justify-content:center;padding:16px;';
		lb.innerHTML = '<div class="ufp-lb-in" style="background:#fff;border-radius:16px;width:min(1100px,100%);max-height:100%;overflow:auto;padding:1rem 1.25rem;display:flex;flex-direction:column;gap:.75rem">'
			+ '<div class="ufp-lb-head" style="display:flex;justify-content:space-between;align-items:center;gap:1rem"><h2 id="' + lbTitleId + '" style="margin:0;font-size:1.15rem">Figure</h2>'
			+ '<button type="button" class="ufp-close uf-btn uf-btn--ghost uf-btn--small" data-lb-close>Close</button></div>'
			+ '<div class="ufp-lb-body" style="text-align:center"></div>'
			+ '<div class="ufp-lb-nav" style="display:flex;justify-content:center;align-items:center;gap:1rem;font-size:13px;color:#566270"><button type="button" class="uf-btn uf-btn--ghost uf-btn--small" data-lb-step="-1">← Previous</button><span data-lb-count></span><button type="button" class="uf-btn uf-btn--ghost uf-btn--small" data-lb-step="1">Next →</button></div></div>';
		document.body.appendChild( lb );
		var lbIdx = 0, lbFocus = null, lbDownSelf = false;
		var lbItems = lbLinks.map( function ( a ) {
			var fig = a.closest( 'figure' );
			var cap = fig ? fig.querySelector( 'figcaption' ) : null;
			var img = a.querySelector( 'img' );
			return { src: a.getAttribute( 'href' ), cap: cap ? cap.textContent : '', alt: ( img && img.getAttribute( 'alt' ) ) || '' };
		} );
		function setBgInert( on ) {
			var p2 = root.closest( '.uf-p2-wrap' );
			if ( p2 ) p2.inert = on;
			else root.inert = on;
		}
		function showLb() {
			var it = lbItems[ lbIdx ];
			var bodyEl = lb.querySelector( '.ufp-lb-body' );
			bodyEl.innerHTML = '';
			var im = document.createElement( 'img' );
			im.src = it.src;
			im.alt = it.alt || it.cap || 'Project figure';
			im.style.cssText = 'display:block;max-width:100%;max-height:70vh;margin:0 auto;border-radius:8px;background:#fff;';
			bodyEl.appendChild( im );
			if ( it.cap ) {
				var p = document.createElement( 'p' );
				p.style.cssText = 'margin:.6rem 0 0;color:#566270;font-size:.95rem;';
				p.textContent = it.cap;
				bodyEl.appendChild( p );
			}
			lb.querySelector( '#' + lbTitleId ).textContent = it.cap || ( 'Figure ' + ( lbIdx + 1 ) );
			var nav = lb.querySelector( '.ufp-lb-nav' );
			nav.hidden = lbItems.length < 2;
			nav.style.display = lbItems.length < 2 ? 'none' : 'flex';
			lb.querySelector( '[data-lb-count]' ).textContent = ( lbIdx + 1 ) + ' / ' + lbItems.length;
		}
		function openLb( i ) {
			lbFocus = document.activeElement;
			lbIdx = i;
			lb.hidden = false;
			lb.style.display = 'flex';
			setBgInert( true );
			showLb();
			lb.querySelector( '[data-lb-close]' ).focus();
		}
		function closeLb() {
			lb.hidden = true;
			lb.style.display = 'none';
			lb.querySelector( '.ufp-lb-body' ).innerHTML = '';
			setBgInert( false );
			if ( lbFocus && lbFocus.focus ) lbFocus.focus();
			lbFocus = null;
		}
		lbLinks.forEach( function ( a, i ) {
			a.addEventListener( 'click', function ( e ) { e.preventDefault(); openLb( i ); } );
		} );
		lb.querySelector( '[data-lb-close]' ).addEventListener( 'click', closeLb );
		lb.addEventListener( 'pointerdown', function ( e ) { lbDownSelf = e.target === lb; } );
		lb.addEventListener( 'click', function ( e ) { if ( lbDownSelf && e.target === lb ) closeLb(); lbDownSelf = false; } );
		lb.querySelectorAll( '[data-lb-step]' ).forEach( function ( b ) {
			b.addEventListener( 'click', function () {
				lbIdx = ( lbIdx + Number( b.getAttribute( 'data-lb-step' ) ) + lbItems.length ) % lbItems.length;
				showLb();
			} );
		} );
		document.addEventListener( 'keydown', function ( e ) {
			if ( lb.hidden ) return;
			if ( e.key === 'Escape' ) { closeLb(); return; }
			if ( e.key === 'ArrowLeft' && lbItems.length > 1 ) { lbIdx = ( lbIdx - 1 + lbItems.length ) % lbItems.length; showLb(); return; }
			if ( e.key === 'ArrowRight' && lbItems.length > 1 ) { lbIdx = ( lbIdx + 1 ) % lbItems.length; showLb(); return; }
			if ( e.key === 'Tab' ) {
				var nodes = Array.prototype.slice.call( lb.querySelectorAll( 'button' ) ).filter( function ( b ) { return ! b.disabled && b.offsetParent !== null; } );
				if ( ! nodes.length ) return;
				var first = nodes[ 0 ], last = nodes[ nodes.length - 1 ];
				if ( e.shiftKey && ( document.activeElement === first || ! lb.contains( document.activeElement ) ) ) { e.preventDefault(); last.focus(); }
				else if ( ! e.shiftKey && ( document.activeElement === last || ! lb.contains( document.activeElement ) ) ) { e.preventDefault(); first.focus(); }
			}
		} );
	}

	/* ------------------------------------------------------------------
	 * Block diagram (generated from subsystems + connections)
	 * ---------------------------------------------------------------- */
	var CATEGORY_STYLE = {
		perception: [ '#e0f2fe', '#0369a1' ],
		localization: [ '#ecfeff', '#0e7490' ],
		planning: [ '#ede9fe', '#6d28d9' ],
		control: [ '#dcfce7', '#15803d' ],
		task_allocation: [ '#fef3c7', '#b45309' ],
		fleet_coordination: [ '#ffe4e6', '#be123c' ],
		communication: [ '#f1f5f9', '#475569' ],
		other: [ '#f4f4f5', '#52525b' ],
	};

	function mmLabel( s ) {
		// Inside a quoted Mermaid label: escape quotes and angle brackets as Mermaid entities.
		return String( s == null ? '' : s )
			.replace( /"/g, '#quot;' )
			.replace( /</g, '#lt;' )
			.replace( />/g, '#gt;' );
	}

	function buildMermaid( spec, dir ) {
		var lines = [ 'flowchart ' + dir ];
		var used = {};
		spec.nodes.forEach( function ( n ) {
			used[ n.category ] = true;
			lines.push( '  n_' + n.id + '["' + mmLabel( n.name ) + '"]:::cat_' + n.category );
		} );
		spec.edges.forEach( function ( e ) {
			lines.push( '  n_' + e.from + ' -->' + ( e.signal ? '|"' + mmLabel( e.signal ) + '"|' : '' ) + ' n_' + e.to );
		} );
		Object.keys( used ).forEach( function ( c ) {
			var st = CATEGORY_STYLE[ c ] || CATEGORY_STYLE.other;
			lines.push( '  classDef cat_' + c + ' fill:' + st[ 0 ] + ',stroke:' + st[ 1 ] + ',stroke-width:2px,color:#111827' );
		} );
		return lines.join( '\n' );
	}

	var diagram = root.querySelector( '[data-uf-diagram]' );
	var diagramDir = null;
	var diagramSeq = 0;

	function mountSvgSafe( container, svgMarkup ) {
		var doc = new DOMParser().parseFromString( String( svgMarkup || '' ), 'image/svg+xml' );
		var parsed = doc && doc.documentElement;
		if ( ! parsed || parsed.nodeName.toLowerCase() !== 'svg' ) {
			throw new Error( 'invalid svg' );
		}
		parsed.querySelectorAll( 'script' ).forEach( function ( el ) { el.remove(); } );
		parsed.querySelectorAll( '*' ).forEach( function ( el ) {
			Array.prototype.slice.call( el.attributes ).forEach( function ( attr ) {
				var name = attr.name.toLowerCase(), val = String( attr.value || '' ).trim();
				if ( name.slice( 0, 2 ) === 'on' || ( ( name === 'href' || name === 'xlink:href' ) && /^javascript:/i.test( val ) ) ) {
					el.removeAttribute( attr.name );
				}
			} );
		} );
		container.replaceChildren( document.importNode( parsed, true ) );
	}

	function drawDiagram() {
		if ( ! diagram || ! window.mermaid ) {
			return;
		}
		var spec;
		try {
			spec = JSON.parse( diagram.getAttribute( 'data-uf-diagram' ) );
		} catch {
			return;
		}
		if ( ! spec || ! Array.isArray( spec.nodes ) || ! spec.nodes.length ) {
			diagram.innerHTML = '';
			return;
		}
		var dir = diagram.clientWidth < 640 ? 'TD' : ( isRtl() ? 'RL' : 'LR' );
		if ( dir === diagramDir ) {
			return;
		}
		diagramDir = dir;
		var seq = ++diagramSeq;
		var id = 'uf-mermaid-' + seq;
		window.mermaid
			.render( id, buildMermaid( spec, dir ) )
			.then( function ( out ) {
				if ( seq !== diagramSeq ) return;
				mountSvgSafe( diagram, out.svg );
				diagram.classList.add( 'is-rendered' );
				var svg = diagram.querySelector( 'svg' );
				if ( svg ) {
					svg.removeAttribute( 'height' );
					svg.style.maxWidth = '100%';
				}
				// Make each block open its subsystem.
				diagram.querySelectorAll( 'g.node' ).forEach( function ( g ) {
					var m = /flowchart-n_([a-z][a-z0-9_]*)-\d+$/.exec( g.id || '' );
					if ( ! m ) return;
					var sid = m[ 1 ];
					var name = spec.nodes.filter( function ( n ) { return n.id === sid; } )[ 0 ];
					g.classList.add( 'uf-node' );
					g.setAttribute( 'data-sid', sid );
					g.setAttribute( 'tabindex', '0' );
					g.setAttribute( 'role', 'button' );
					g.setAttribute( 'aria-label', 'Open subsystem: ' + ( name ? name.name : sid ) );
					g.addEventListener( 'click', function () { openSubsystem( sid ); } );
					if ( sid === currentId ) g.classList.add( 'is-current' );
					g.addEventListener( 'keydown', function ( e ) {
						if ( e.key === 'Enter' || e.key === ' ' ) {
							e.preventDefault();
							openSubsystem( sid );
						}
					} );
				} );
			} )
			.catch( function () {
				if ( seq !== diagramSeq ) return;
				diagramDir = null;
				diagram.innerHTML = '<p class="uf-empty">The diagram could not be drawn. See “Connections as text” below.</p>';
			} );
	}

	if ( diagram && window.mermaid ) {
		window.mermaid.initialize( {
			startOnLoad: false,
			securityLevel: 'strict',
			theme: 'base',
			fontFamily: 'inherit',
			themeVariables: {
				fontSize: '15px',
				lineColor: '#64748b',
				primaryTextColor: '#111827',
				edgeLabelBackground: '#ffffff',
			},
			flowchart: { curve: 'basis', padding: 14, nodeSpacing: 40, rankSpacing: 56, htmlLabels: true },
		} );
		drawDiagram();
		var rt;
		window.addEventListener( 'resize', function () {
			clearTimeout( rt );
			rt = setTimeout( drawDiagram, 150 );
		} );
	}

	/* ------------------------------------------------------------------
	 * Engagement counters: one view per page load, one "simulation use" each time
	 * a visitor opens Break it (qcar-project.js). No cookies, no IDs.
	 * ---------------------------------------------------------------- */
	var T = window.UNFOLD_TRACK;
	function track( kind ) {
		if ( ! T ) return;
		var headers = { 'Content-Type': 'application/json' };
		if ( T.nonce ) headers[ 'X-WP-Nonce' ] = T.nonce;
		try {
			fetch( T.url, { method: 'POST', credentials: 'same-origin', keepalive: true, headers: headers, body: JSON.stringify( { project: T.project, kind: kind } ) } ).catch( function () {} );
		} catch {}
	}
	if ( T ) {
		track( 'view' );
	}
	window.UnfoldTrack = track;

	/* ------------------------------------------------------------------
	 * CSV plots
	 * ---------------------------------------------------------------- */
	root.querySelectorAll( '[data-uf-csv]' ).forEach( function ( el ) {
		if ( ! window.Plotly ) {
			el.innerHTML = '';
			return;
		}
		// Declared columns (data_files[].columns) choose what to plot: first = x axis, the rest = y.
		// With none declared, column 1 is x and every other column is plotted.
		var units = {}, declared = [];
		try {
			JSON.parse( el.getAttribute( 'data-uf-columns' ) || '[]' ).forEach( function ( c ) {
				units[ c.name ] = c.unit;
				declared.push( c.name );
			} );
		} catch {}
		fetch( el.getAttribute( 'data-uf-csv' ), { credentials: 'same-origin' } )
			.then( function ( r ) { if ( ! r.ok ) throw new Error( r.status ); return r.text(); } )
			.then( function ( txt ) {
				var curWidth = el.clientWidth || window.innerWidth;
				var spec = buildPlotSpec( txt, declared, units, curWidth );
				el.innerHTML = '';
				window.Plotly.newPlot( el, spec.traces, spec.layout, {
					responsive: true,
					displaylogo: false,
					displayModeBar: 'hover',
					modeBarButtonsToRemove: [ 'select2d', 'lasso2d', 'autoScale2d', 'hoverClosestCartesian', 'hoverCompareCartesian', 'toggleSpikelines' ],
				} );
				if ( typeof ResizeObserver !== 'undefined' && window.Plotly.relayout ) {
					var wasNarrow = curWidth < 520;
					var relayoutTimer = 0;
					new ResizeObserver( function () {
						clearTimeout( relayoutTimer );
						relayoutTimer = setTimeout( function () {
							var wNow = el.clientWidth || window.innerWidth;
							var nowNarrow = wNow < 520;
							if ( nowNarrow !== wasNarrow ) {
								wasNarrow = nowNarrow;
								var nextSpec = buildPlotSpec( txt, declared, units, wNow );
								window.Plotly.relayout( el, nextSpec.layout );
							}
						}, 150 );
					} ).observe( el );
				}
			} )
			.catch( function () {
				el.innerHTML = '<p class="uf-empty">This data file could not be loaded.</p>';
			} );
	} );
} )();
