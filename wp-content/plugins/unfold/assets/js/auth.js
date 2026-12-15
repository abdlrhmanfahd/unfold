/**
 * Auth form helpers: show/hide password toggle and inline client-side validation.
 */
( function () {
	'use strict';

	document.querySelectorAll( '[data-uf-toggle-pw]' ).forEach( function ( btn ) {
		btn.addEventListener( 'click', function () {
			var wrap = btn.closest( '.uf-pw-wrap' );
			var input = wrap ? wrap.querySelector( 'input' ) : null;
			if ( ! input ) return;
			var show = input.type === 'password';
			var showLbl = ( btn.getAttribute && btn.getAttribute( 'data-label-show' ) ) || 'Show';
			var hideLbl = ( btn.getAttribute && btn.getAttribute( 'data-label-hide' ) ) || 'Hide';
			var showAria = ( btn.getAttribute && btn.getAttribute( 'data-label-show-aria' ) ) || 'Show password';
			var hideAria = ( btn.getAttribute && btn.getAttribute( 'data-label-hide-aria' ) ) || 'Hide password';
			input.type = show ? 'text' : 'password';
			btn.textContent = show ? hideLbl : showLbl;
			btn.setAttribute( 'aria-pressed', show ? 'true' : 'false' );
			btn.setAttribute( 'aria-label', show ? hideAria : showAria );
		} );
	} );

	if ( typeof document.createElement !== 'function' ) return;

	var errCounter = 0;
	function setFieldError( input, msg ) {
		if ( ! input ) return;
		var wrap = input.closest( '.uf-field' );
		var old = wrap ? wrap.querySelector( '.uf-field-err' ) : null;
		if ( old ) old.remove();
		if ( ! msg ) {
			input.removeAttribute( 'aria-invalid' );
			return;
		}
		input.setAttribute( 'aria-invalid', 'true' );
		var errId = 'uf-ferr-' + ( ++errCounter );
		var span = document.createElement( 'small' );
		span.className = 'uf-field-err';
		span.id = errId;
		span.setAttribute( 'role', 'alert' );
		span.textContent = msg;
		var curDesc = ( input.getAttribute( 'aria-describedby' ) || '' ).split( /\s+/ ).filter( function ( id ) {
			return id && id.indexOf( 'uf-ferr-' ) !== 0;
		} );
		curDesc.push( errId );
		input.setAttribute( 'aria-describedby', curDesc.join( ' ' ) );
		if ( wrap ) wrap.appendChild( span );
	}

	document.querySelectorAll( '[data-uf-auth-form]' ).forEach( function ( form ) {
		if ( ! form.getAttribute || ! form.getAttribute( 'data-uf-auth-form' ) ) return;
		var kind = form.getAttribute( 'data-uf-auth-form' );
		form.querySelectorAll( 'input' ).forEach( function ( inp ) {
			inp.addEventListener( 'input', function () {
				if ( inp.getAttribute( 'aria-invalid' ) === 'true' ) setFieldError( inp, '' );
			} );
		} );
		form.addEventListener( 'submit', function ( e ) {
			var firstBad = null;
			function fail( inp, msg ) {
				setFieldError( inp, msg );
				if ( ! firstBad ) firstBad = inp;
			}
			form.querySelectorAll( 'input' ).forEach( function ( inp ) { setFieldError( inp, '' ); } );

			if ( kind === 'login' ) {
				var log = form.querySelector( 'input[name="log"]' );
				var pwd = form.querySelector( 'input[name="pwd"]' );
				if ( log && ! log.value.trim() ) fail( log, 'Enter your email address.' );
				if ( pwd && ! pwd.value ) fail( pwd, 'Enter your password.' );
			} else if ( kind === 'forgot' ) {
				var flog = form.querySelector( 'input[name="log"]' );
				if ( flog && ! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test( flog.value.trim() ) ) fail( flog, 'Enter a valid email address.' );
			} else if ( kind === 'otp' ) {
				var otp = form.querySelector( 'input[name="otp"]' );
				var cleanOtp = otp ? otp.value.replace( /\s+/g, '' ) : '';
				if ( otp && ! /^\d{6}$/.test( cleanOtp ) ) fail( otp, 'Enter the 6-digit verification code.' );
			} else if ( kind === 'reset' ) {
				var p1 = form.querySelector( 'input[name="new_pass"]' );
				var p2 = form.querySelector( 'input[name="confirm_pass"]' );
				if ( p1 && p1.value.length < 8 ) fail( p1, 'Choose a password of at least 8 characters.' );
				if ( p2 && p1 && p2.value !== p1.value ) fail( p2, 'The two passwords do not match.' );
			} else if ( kind === 'register' ) {
				var nameEl = form.querySelector( 'input[name="uf_name"]' );
				var mailEl = form.querySelector( 'input[name="uf_email"]' );
				var passEl = form.querySelector( 'input[name="uf_password"]' );
				var domains = ( form.getAttribute( 'data-uf-domains' ) || '' ).split( ',' ).map( function ( d ) { return d.trim().toLowerCase(); } ).filter( Boolean );
				if ( nameEl && nameEl.value.trim().length < 2 ) fail( nameEl, 'Enter your full name.' );
				if ( mailEl ) {
					var mv = mailEl.value.trim().toLowerCase();
					if ( ! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test( mv ) ) {
						fail( mailEl, 'Enter a valid email address.' );
					} else if ( domains.length ) {
						var dom = mv.slice( mv.lastIndexOf( '@' ) + 1 );
						if ( domains.indexOf( dom ) === -1 ) fail( mailEl, 'Use an email ending in @' + domains.join( ' or @' ) + '.' );
					}
				}
				if ( passEl && passEl.value.length < 8 ) fail( passEl, 'Choose a password of at least 8 characters.' );
			}
			if ( firstBad ) {
				e.preventDefault();
				firstBad.focus();
			}
		} );
	} );
} )();
