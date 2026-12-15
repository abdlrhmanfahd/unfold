<?php
/**
 * Project lifecycle, uploads and the extraction job queue.
 *
 * States (meta _unfold_state):
 *   queued      ZIP accepted, waiting for the extraction worker
 *   extracting  a worker has claimed the job
 *   failed      extraction failed (the owner can try again)
 *   review      the owner checks/edits the extracted data
 *   submitted   sent to the instructor
 *   changes     returned by the instructor with notes
 *   approved    published on the public site
 *
 * Every transition is appended to an event log (meta _unfold_events), which the
 * instructor statistics are computed from.
 *
 * Uploaded ZIPs are never unpacked to a public folder. They live in a private
 * directory with a random name; entries are read through ZipArchive streams, only
 * referenced images and CSV/TSV data files are copied into the media library
 * (videos and source code/reports are not retained), and upload.zip is deleted
 * automatically once extraction completes.
 */

defined( 'ABSPATH' ) || exit;

class Unfold_Workflow {

	const STATES = array( 'queued', 'extracting', 'failed', 'review', 'submitted', 'changes', 'approved' );

	/** Editable by the project owner in these states. */
	const OWNER_EDITABLE = array( 'failed', 'review', 'changes' );

	const MAX_ZIP_BYTES      = 1073741824; // 1 GB compressed.
	const MAX_UNPACKED_BYTES = 3221225472; // 3 GB uncompressed (zip-bomb guard).
	const MAX_ENTRIES        = 20000;
	const MAX_ATTACH_BYTES   = 26214400;   // 25 MB per file copied to the media library.
	const CHUNK_BYTES        = 8388608;    // 8 MB upload chunks.
	const CLAIM_TIMEOUT      = 1800;       // A claimed job is re-queued after 30 min without a result.
	const META_REVIEWER      = '_unfold_reviewer_id';

	/** Extensions never copied anywhere (only listed in the manifest). */
	const BLOCKED_EXT = array( 'php', 'phtml', 'phar', 'php3', 'php4', 'php5', 'php7', 'pht', 'htaccess', 'htpasswd', 'exe', 'dll', 'bat', 'cmd', 'com', 'msi', 'ps1', 'vbs', 'scr', 'sh', 'jar', 'svg', 'html', 'htm' );

	public static function init() {
		add_action( 'init', array( __CLASS__, 'legacy_states' ), 30 );
		add_action( 'before_delete_post', array( __CLASS__, 'cleanup_project_storage' ) );
	}

	/* ---------------------------------------------------------------------
	 * State & events
	 * ------------------------------------------------------------------ */

	public static function state( $post_id ) {
		$s = get_post_meta( $post_id, '_unfold_state', true );
		if ( ! $s ) {
			return 'publish' === get_post_status( $post_id ) ? 'approved' : 'review';
		}
		return $s;
	}

	/** Projects made before the portals (imported by CLI) count as approved. */
	public static function legacy_states() {
		if ( get_option( 'unfold_legacy_states_done' ) ) {
			return;
		}
		foreach ( get_posts( array( 'post_type' => Unfold_Post_Type::TYPE, 'post_status' => 'any', 'numberposts' => -1, 'fields' => 'ids' ) ) as $id ) {
			if ( ! get_post_meta( $id, '_unfold_state', true ) ) {
				update_post_meta( $id, '_unfold_state', 'publish' === get_post_status( $id ) ? 'approved' : 'review' );
			}
		}
		update_option( 'unfold_legacy_states_done', 1 );
	}

	/** @return array[] events, oldest first */
	public static function events( $post_id ) {
		$e = get_post_meta( $post_id, '_unfold_events', true );
		return is_array( $e ) ? $e : array();
	}

	public static function log( $post_id, $action, $note = '', $extra = array() ) {
		$events   = self::events( $post_id );
		$events[] = array_merge(
			array(
				't'      => time(),
				'user'   => get_current_user_id(),
				'action' => $action,
				'note'   => (string) $note,
			),
			$extra
		);
		update_post_meta( $post_id, '_unfold_events', $events );
	}

	public static function set_state( $post_id, $state, $note = '' ) {
		if ( ! in_array( $state, self::STATES, true ) ) {
			return;
		}
		$from = self::state( $post_id );
		update_post_meta( $post_id, '_unfold_state', $state );
		self::log( $post_id, 'state', $note, array( 'from' => $from, 'to' => $state ) );

		// Only approved projects are public.
		$want = 'approved' === $state ? 'publish' : ( 'submitted' === $state ? 'pending' : 'draft' );
		if ( get_post_status( $post_id ) !== $want ) {
			wp_update_post( array( 'ID' => $post_id, 'post_status' => $want ) );
		}
	}

	/* ---------------------------------------------------------------------
	 * Permissions
	 * ------------------------------------------------------------------ */

	public static function is_owner( $post_id, $user_id = null ) {
		$user_id = $user_id ?: get_current_user_id();
		return $user_id && (int) get_post_field( 'post_author', $post_id ) === (int) $user_id;
	}

	/** Whether the project author can review projects directly (instructor / admin). */
	public static function author_is_reviewer( $post_id ) {
		$author_id = (int) get_post_field( 'post_author', $post_id );
		return $author_id && user_can( $author_id, Unfold_Accounts::CAP_REVIEW );
	}

	public static function assigned_reviewer( $post_id ) {
		return (int) get_post_meta( $post_id, self::META_REVIEWER, true );
	}

	public static function reviewer_name( $post_id ) {
		$uid = self::assigned_reviewer( $post_id );
		if ( ! $uid ) {
			return '';
		}
		$u = get_userdata( $uid );
		return $u ? ( $u->display_name ?: $u->user_login ) : '';
	}

	public static function set_reviewer( $post_id, $reviewer_id ) {
		$reviewer_id = (int) $reviewer_id;
		if ( $reviewer_id > 0 && ! user_can( $reviewer_id, Unfold_Accounts::CAP_REVIEW ) ) {
			return new WP_Error( 'unfold_reviewer', __( 'Selected reviewer does not have instructor access.', 'unfold' ), array( 'status' => 400 ) );
		}
		if ( $reviewer_id > 0 ) {
			update_post_meta( $post_id, self::META_REVIEWER, $reviewer_id );
		} else {
			delete_post_meta( $post_id, self::META_REVIEWER );
		}
		self::log( $post_id, 'assign', '', array( 'reviewer' => $reviewer_id ) );
		return true;
	}

	/** Whether a user can review, edit during review, or moderate this project. */
	public static function can_review( $post_id, $user_id = null ) {
		$user_id = $user_id ? (int) $user_id : get_current_user_id();
		if ( ! $user_id || ! user_can( $user_id, Unfold_Accounts::CAP_REVIEW ) ) {
			return false;
		}
		if ( Unfold_Accounts::can_manage_roles( $user_id ) ) {
			return true;
		}
		if ( self::is_owner( $post_id, $user_id ) ) {
			return true;
		}
		// Peer instructors cannot moderate another instructor's project.
		if ( self::author_is_reviewer( $post_id ) ) {
			return false;
		}
		$assigned = self::assigned_reviewer( $post_id );
		return $assigned ? ( $assigned === $user_id ) : Unfold_Accounts::can_manage_roles( $user_id );
	}

	public static function can_view( $post_id ) {
		return Unfold_Post_Type::TYPE === get_post_type( $post_id )
			&& ( self::can_review( $post_id ) || ( current_user_can( Unfold_Accounts::CAP_SUBMIT ) && self::is_owner( $post_id ) ) );
	}

	public static function can_edit( $post_id ) {
		$state = self::state( $post_id );
		if ( Unfold_Accounts::can_manage_roles() ) {
			return ! in_array( $state, array( 'queued', 'extracting' ), true );
		}
		if ( self::can_review( $post_id ) ) {
			return self::is_owner( $post_id )
				? ! in_array( $state, array( 'queued', 'extracting' ), true )
				: in_array( $state, array( 'submitted', 'approved' ), true );
		}
		return self::can_view( $post_id ) && in_array( $state, self::OWNER_EDITABLE, true );
	}

	/* ---------------------------------------------------------------------
	 * Private storage
	 * ------------------------------------------------------------------ */

	public static function private_root() {
		$dir = WP_CONTENT_DIR . '/unfold-private';
		if ( ! is_dir( $dir ) ) {
			wp_mkdir_p( $dir );
		}
		// Deny web access on Apache/IIS; the random sub-folder names protect other servers.
		foreach ( array(
			'.htaccess'  => "Require all denied\nDeny from all\n",
			'web.config' => '<?xml version="1.0"?><configuration><system.webServer><authorization><deny users="*" /></authorization></system.webServer></configuration>',
			'index.php'  => "<?php // Silence.\n",
		) as $f => $c ) {
			if ( ! file_exists( "$dir/$f" ) ) {
				file_put_contents( "$dir/$f", $c ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			}
		}
		return $dir;
	}

	public static function project_dir( $post_id ) {
		$key = get_post_meta( $post_id, '_unfold_store_key', true );
		if ( ! $key ) {
			$key = bin2hex( random_bytes( 16 ) );
			update_post_meta( $post_id, '_unfold_store_key', $key );
		}
		$dir = self::private_root() . '/' . $key;
		wp_mkdir_p( $dir );
		return $dir;
	}

	/** The AI reader is polling now, or the site can start it by itself (launch_extractor). */
	public static function reader_available() {
		$can_spawn = ( 'Windows' === PHP_OS_FAMILY ) ? function_exists( 'popen' ) : function_exists( 'exec' );
		return self::reader_running() || ( defined( 'UNFOLD_EXTRACT_PYTHON' ) && defined( 'UNFOLD_EXTRACT_WORKER' ) && $can_spawn );
	}

	/**
	 * How long reading a project has taken here (median of finished jobs, seconds), so the page can
	 * say "usually about N min" from real runs. Null until there is at least one.
	 */
	public static function typical_read_seconds() {
		$cached = get_transient( 'unfold_typical_read' );
		if ( false !== $cached ) {
			return $cached ? (int) $cached : null;
		}
		$d = array();
		foreach ( get_posts( array( 'post_type' => Unfold_Post_Type::TYPE, 'post_status' => 'any', 'numberposts' => 200, 'fields' => 'ids', 'meta_key' => '_unfold_job' ) ) as $id ) { // phpcs:ignore WordPress.DB.SlowDBQuery
			$j = get_post_meta( $id, '_unfold_job', true );
			if ( is_array( $j ) && ! empty( $j['finished_at'] ) && ! empty( $j['claimed_at'] ) && $j['finished_at'] > $j['claimed_at'] ) {
				$d[] = (int) $j['finished_at'] - (int) $j['claimed_at'];
			}
		}
		sort( $d );
		$m = $d ? $d[ intdiv( count( $d ), 2 ) ] : 0;
		set_transient( 'unfold_typical_read', $m, HOUR_IN_SECONDS );
		return $m ? $m : null;
	}

	public static function reader_running() {
		$seen = (int) get_option( 'unfold_worker_seen', 0 );
		return $seen && time() - $seen < 120;
	}

	public static function zip_path( $post_id ) {
		$key = get_post_meta( $post_id, '_unfold_store_key', true );
		if ( ! $key ) {
			return null;
		}
		$p = self::private_root() . '/' . $key . '/upload.zip';
		return is_file( $p ) ? $p : null;
	}

	/**
	 * Delete the raw uploaded ZIP for a project once extraction has saved its
	 * structured JSON, referenced images, and CSV data files.
	 */
	public static function purge_project_zip( $post_id ) {
		$key = get_post_meta( $post_id, '_unfold_store_key', true );
		if ( ! $key ) {
			return false;
		}
		$dir = self::private_root() . '/' . $key;
		$zip = $dir . '/upload.zip';
		$removed = false;
		if ( is_file( $zip ) ) {
			wp_delete_file( $zip );
			$removed = ! is_file( $zip );
		}
		if ( is_dir( $dir ) ) {
			@rmdir( $dir ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
		}
		return $removed;
	}

	/** Remove any leftover private files when a project post is permanently deleted. */
	public static function cleanup_project_storage( $post_id ) {
		if ( Unfold_Post_Type::TYPE !== get_post_type( $post_id ) ) {
			return;
		}
		$key = get_post_meta( $post_id, '_unfold_store_key', true );
		if ( ! $key ) {
			return;
		}
		$dir = self::private_root() . '/' . $key;
		if ( ! is_dir( $dir ) ) {
			return;
		}
		foreach ( new RecursiveIteratorIterator( new RecursiveDirectoryIterator( $dir, FilesystemIterator::SKIP_DOTS ), RecursiveIteratorIterator::CHILD_FIRST ) as $f ) {
			$f->isDir() ? @rmdir( $f->getPathname() ) : wp_delete_file( $f->getPathname() ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
		}
		@rmdir( $dir ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
	}

	/* ---------------------------------------------------------------------
	 * Chunked upload
	 * ------------------------------------------------------------------ */

	public static function upload_dir( $upload_id ) {
		return self::private_root() . '/tmp-' . $upload_id;
	}

	/**
	 * Remove uploads that stopped halfway (a closed tab, a lost connection): any tmp-* folder whose
	 * upload record has expired (they last a day) and that has not grown for a day. Runs when a new
	 * upload starts, for projects and 3D worlds alike.
	 */
	public static function purge_stale_uploads() {
		foreach ( (array) glob( self::private_root() . '/tmp-*', GLOB_ONLYDIR ) as $dir ) {
			$id   = substr( basename( $dir ), 4 );
			$part = $dir . '/part';
			$age  = time() - ( is_file( $part ) ? filemtime( $part ) : filemtime( $dir ) );
			if ( $age < DAY_IN_SECONDS || false !== get_transient( 'unfold_upload_' . $id ) ) {
				continue;
			}
			foreach ( (array) glob( $dir . '/*' ) as $f ) {
				if ( is_file( $f ) ) {
					wp_delete_file( $f );
				}
			}
			@rmdir( $dir ); // phpcs:ignore WordPress.PHP.NoSilencedErrors, WordPress.WP.AlternativeFunctions
		}
	}

	public static function user_upload_slot_available( $user_id, $max_active = 5 ) {
		$user_id = (int) $user_id;
		$active  = 0;
		foreach ( (array) glob( self::private_root() . '/tmp-*', GLOB_ONLYDIR ) as $dir ) {
			$id = substr( basename( $dir ), 4 );
			$u  = get_transient( 'unfold_upload_' . $id );
			if ( is_array( $u ) && (int) ( $u['user'] ?? 0 ) === $user_id ) {
				$active++;
			}
		}
		return $active < $max_active;
	}

	public static function start_upload( $name, $size ) {
		self::purge_stale_uploads();
		if ( $size <= 0 || $size > self::MAX_ZIP_BYTES ) {
			return new WP_Error( 'unfold_size', __( 'The file must be smaller than 1 GB.', 'unfold' ), array( 'status' => 400 ) );
		}
		$ext = strtolower( pathinfo( $name, PATHINFO_EXTENSION ) );
		if ( ! in_array( $ext, array( 'pdf', 'docx', 'zip' ), true ) ) {
			return new WP_Error( 'unfold_type', __( 'Upload a .pdf, .docx, or .zip file.', 'unfold' ), array( 'status' => 400 ) );
		}
		if ( ! self::user_upload_slot_available( get_current_user_id() ) ) {
			return new WP_Error( 'unfold_quota', __( 'Too many uploads in progress. Finish or wait for existing uploads.', 'unfold' ), array( 'status' => 429 ) );
		}
		$id = bin2hex( random_bytes( 16 ) );
		wp_mkdir_p( self::upload_dir( $id ) );
		set_transient(
			'unfold_upload_' . $id,
			array( 'user' => get_current_user_id(), 'name' => sanitize_file_name( $name ), 'size' => (int) $size, 'received' => 0 ),
			DAY_IN_SECONDS
		);
		return array( 'upload_id' => $id, 'chunk_bytes' => self::CHUNK_BYTES );
	}

	public static function put_chunk( $upload_id, $offset, $bytes ) {
		$u = get_transient( 'unfold_upload_' . $upload_id );
		if ( ! $u || (int) $u['user'] !== get_current_user_id() ) {
			return new WP_Error( 'unfold_upload', __( 'Upload not found or expired.', 'unfold' ), array( 'status' => 404 ) );
		}
		if ( (int) $offset !== (int) $u['received'] ) {
			return new WP_Error( 'unfold_offset', __( 'Chunk out of order.', 'unfold' ), array( 'status' => 409, 'expected' => $u['received'] ) );
		}
		$len = strlen( $bytes );
		if ( 0 === $len || $len > self::CHUNK_BYTES || $u['received'] + $len > $u['size'] ) {
			return new WP_Error( 'unfold_chunk', __( 'Invalid chunk.', 'unfold' ), array( 'status' => 400 ) );
		}
		$part = self::upload_dir( $upload_id ) . '/part';
		$fh   = @fopen( $part, 'c+b' ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
		if ( ! $fh ) {
			return new WP_Error( 'unfold_io', __( 'Could not open upload buffer.', 'unfold' ), array( 'status' => 500 ) );
		}
		if ( ! flock( $fh, LOCK_EX ) ) {
			fclose( $fh ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			return new WP_Error( 'unfold_io', __( 'Upload is busy, retry shortly.', 'unfold' ), array( 'status' => 409 ) );
		}
		clearstatcache( true, $part );
		$actual = is_file( $part ) ? (int) filesize( $part ) : 0;
		if ( $actual !== (int) $offset ) {
			flock( $fh, LOCK_UN );
			fclose( $fh ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			return new WP_Error( 'unfold_offset', __( 'Chunk out of order.', 'unfold' ), array( 'status' => 409, 'expected' => $actual ) );
		}
		fseek( $fh, $actual );
		$written = fwrite( $fh, $bytes ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		fflush( $fh );
		flock( $fh, LOCK_UN );
		fclose( $fh ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		if ( false === $written || $written !== $len ) {
			return new WP_Error( 'unfold_io', __( 'Failed writing upload chunk.', 'unfold' ), array( 'status' => 500 ) );
		}
		$u['received'] = $actual + $len;
		set_transient( 'unfold_upload_' . $upload_id, $u, DAY_IN_SECONDS );
		return array( 'received' => $u['received'] );
	}

	/**
	 * Finish an upload: validate the archive/report, create or update the project, and optionally queue AI extraction.
	 */
	public static function finish_upload( $upload_id, $post_id = 0, $ai = null, $skip_extract = false ) {
		$u = get_transient( 'unfold_upload_' . $upload_id );
		if ( ! $u || (int) $u['user'] !== get_current_user_id() || ! empty( $u['world'] ) ) {
			return new WP_Error( 'unfold_upload', __( 'Upload not found or expired.', 'unfold' ), array( 'status' => 404 ) );
		}
		$part = self::upload_dir( $upload_id ) . '/part';
		if ( (int) $u['received'] !== (int) $u['size'] || ! is_file( $part ) ) {
			return new WP_Error( 'unfold_incomplete', __( 'The upload is incomplete.', 'unfold' ), array( 'status' => 400 ) );
		}
		delete_transient( 'unfold_upload_' . $upload_id );

		$ext = strtolower( pathinfo( (string) $u['name'], PATHINFO_EXTENSION ) );
		if ( in_array( $ext, array( 'pdf', 'docx' ), true ) ) {
			$head = @file_get_contents( $part, false, null, 0, 16 ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
			$ok_magic = ( 'pdf' === $ext )
				? ( is_string( $head ) && false !== strpos( $head, '%PDF' ) )
				: ( is_string( $head ) && 0 === strpos( $head, 'PK' ) );
			if ( ! $ok_magic || ! class_exists( 'ZipArchive' ) ) {
				self::cleanup_upload( $upload_id );
				return new WP_Error( 'unfold_report_file', __( 'This file does not appear to be a valid PDF or Word (.docx) document.', 'unfold' ), array( 'status' => 400 ) );
			}
			$wrapped = self::upload_dir( $upload_id ) . '/wrapped.zip';
			$wrap    = new ZipArchive();
			if ( true !== $wrap->open( $wrapped, ZipArchive::CREATE | ZipArchive::OVERWRITE ) || ! $wrap->addFile( $part, $u['name'] ) ) {
				$wrap->close();
				self::cleanup_upload( $upload_id );
				return new WP_Error( 'unfold_io', __( 'Could not package uploaded report.', 'unfold' ), array( 'status' => 500 ) );
			}
			$wrap->close();
			@rename( $wrapped, $part ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
		}

		$manifest = self::inspect_zip( $part );
		if ( is_wp_error( $manifest ) ) {
			self::cleanup_upload( $upload_id );
			return $manifest;
		}

		if ( $post_id ) {
			if ( ! self::can_edit( $post_id ) ) {
				self::cleanup_upload( $upload_id );
				return new WP_Error( 'unfold_forbidden', __( 'You cannot replace the files of this project now.', 'unfold' ), array( 'status' => 403 ) );
			}
		} else {
			$post_id = wp_insert_post(
				array(
					'post_type'   => Unfold_Post_Type::TYPE,
					'post_status' => 'draft',
					'post_title'  => preg_replace( '/\.(zip|pdf|docx)$/i', '', $u['name'] ),
					'post_author' => get_current_user_id(),
				),
				true
			);
			if ( is_wp_error( $post_id ) ) {
				self::cleanup_upload( $upload_id );
				return $post_id;
			}
		}

		$dest = self::project_dir( $post_id ) . '/upload.zip';
		if ( ! @rename( $part, $dest ) ) { // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
			self::cleanup_upload( $upload_id );
			return new WP_Error( 'unfold_io', __( 'Could not move uploaded archive.', 'unfold' ), array( 'status' => 500 ) );
		}
		self::cleanup_upload( $upload_id );

		update_post_meta( $post_id, '_unfold_manifest', $manifest );
		update_post_meta( $post_id, '_unfold_zip_name', $u['name'] );
		update_post_meta( $post_id, '_unfold_report', $manifest['report_guess'] );
		self::log( $post_id, 'upload', $u['name'], array( 'bytes' => $u['size'], 'files' => count( $manifest['files'] ), 'skip_extract' => (bool) $skip_extract ) );
		if ( $skip_extract ) {
			self::set_state( $post_id, 'review', __( 'Files uploaded — ready for AI chat JSON import.', 'unfold' ) );
		} else {
			Unfold_AI::save_project_choice( $post_id, $ai, get_current_user_id() );
			self::queue_extraction( $post_id );
		}
		return $post_id;
	}

	private static function cleanup_upload( $upload_id ) {
		$dir = self::upload_dir( $upload_id );
		if ( is_file( "$dir/part" ) ) {
			wp_delete_file( "$dir/part" );
		}
		if ( is_dir( $dir ) ) {
			rmdir( $dir ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		}
		delete_transient( 'unfold_upload_' . $upload_id );
	}

	/** Category for the manifest and the extraction prompt. */
	public static function kind( $path ) {
		$ext = strtolower( pathinfo( $path, PATHINFO_EXTENSION ) );
		$map = array(
			'report' => array( 'pdf', 'docx', 'doc' ),
			'data'   => array( 'csv', 'tsv', 'mat', 'bag', 'npy', 'npz', 'json', 'parquet', 'xlsx', 'txt', 'log' ),
			'image'  => array( 'png', 'jpg', 'jpeg', 'gif', 'webp' ),
			'video'  => array( 'mp4', 'webm', 'mov' ),
			'code'   => array( 'py', 'm', 'slx', 'mdl', 'ipynb', 'c', 'cpp', 'h', 'hpp', 'js', 'ts', 'java', 'cs', 'rs', 'go', 'yaml', 'yml', 'xml', 'launch', 'md' ),
		);
		foreach ( $map as $k => $exts ) {
			if ( in_array( $ext, $exts, true ) ) {
				return $k;
			}
		}
		return 'other';
	}

	/**
	 * Validate the archive without unpacking it.
	 *
	 * @return array|WP_Error manifest { files: [{path,size,kind}], totals, report_guess }
	 */
	public static function inspect_zip( $file ) {
		if ( ! class_exists( 'ZipArchive' ) ) {
			return new WP_Error( 'unfold_zip', __( 'The server cannot read ZIP files (ZipArchive missing).', 'unfold' ), array( 'status' => 500 ) );
		}
		$zip = new ZipArchive();
		if ( true !== $zip->open( $file, ZipArchive::RDONLY ) ) {
			return new WP_Error( 'unfold_zip', __( 'This is not a valid ZIP file.', 'unfold' ), array( 'status' => 400 ) );
		}
		if ( $zip->numFiles > self::MAX_ENTRIES ) {
			$zip->close();
			return new WP_Error( 'unfold_zip', sprintf( __( 'The ZIP has more than %d files.', 'unfold' ), self::MAX_ENTRIES ), array( 'status' => 400 ) );
		}

		$files  = array();
		$total  = 0;
		$totals = array();
		for ( $i = 0; $i < $zip->numFiles; $i++ ) {
			$st = $zip->statIndex( $i );
			if ( ! $st ) {
				continue;
			}
			$name = str_replace( '\\', '/', $st['name'] );
			if ( '/' === substr( $name, -1 ) ) {
				continue; // Directory.
			}
			// Path traversal / absolute paths.
			if ( preg_match( '#(^|/)\.\.(/|$)#', $name ) || preg_match( '#^([a-zA-Z]:|/)#', $name ) ) {
				$zip->close();
				return new WP_Error( 'unfold_zip', __( 'The ZIP contains unsafe file paths.', 'unfold' ), array( 'status' => 400 ) );
			}
			// Skip OS junk and tool folders.
			if ( preg_match( '#(^|/)(__MACOSX|\.git|\.claude|__pycache__|node_modules|\.venv|venv)/#', $name ) || preg_match( '#(^|/)(\.DS_Store|desktop\.ini|Thumbs\.db)$#i', $name ) ) {
				continue;
			}
			// Symlinks (Unix mode in the external attributes).
			$opsys = 0;
			$attr  = 0;
			if ( $zip->getExternalAttributesIndex( $i, $opsys, $attr ) && ZipArchive::OPSYS_UNIX === $opsys && 0120000 === ( ( $attr >> 16 ) & 0170000 ) ) {
				continue;
			}
			$total += (int) $st['size'];
			if ( $total > self::MAX_UNPACKED_BYTES ) {
				$zip->close();
				return new WP_Error( 'unfold_zip', __( 'The ZIP unpacks to more than 3 GB.', 'unfold' ), array( 'status' => 400 ) );
			}
			$kind              = self::kind( $name );
			$ext               = strtolower( pathinfo( $name, PATHINFO_EXTENSION ) );
			$files[]           = array(
				'path'    => $name,
				'size'    => (int) $st['size'],
				'kind'    => $kind,
				'blocked' => in_array( $ext, self::BLOCKED_EXT, true ),
			);
			$totals[ $kind ]   = ( $totals[ $kind ] ?? 0 ) + 1;
		}
		$zip->close();

		if ( ! $files ) {
			return new WP_Error( 'unfold_zip', __( 'The ZIP is empty.', 'unfold' ), array( 'status' => 400 ) );
		}
		return array(
			'files'        => $files,
			'totals'       => $totals,
			'bytes'        => $total,
			'report_guess' => self::guess_report( $files ),
		);
	}

	/** Most likely project report: a PDF/DOCX named like a report, not a template or brief. */
	public static function guess_report( $files ) {
		$best = null;
		$best_score = -INF;
		foreach ( $files as $f ) {
			if ( 'report' !== $f['kind'] ) {
				continue;
			}
			$n     = strtolower( $f['path'] );
			$score = 0;
			$score += preg_match( '/report/', $n ) ? 40 : 0;
			$score += preg_match( '/team|group|final|project|problem/', $n ) ? 15 : 0;
			$score -= preg_match( '/requirement|template|guide|instruction|activity|rubric|lab_guide|weekly|brief/', $n ) ? 50 : 0;
			$score -= preg_match( '#(^|/)(reference|references|papers|literature|reading|citations|vendor|third_party|archive|old)/#', $n ) ? 80 : 0;
			$score -= preg_match( '/et_al|et-al|arxiv|ieee/', $n ) ? 40 : 0;
			$score += '.pdf' === substr( $n, -4 ) ? 8 : 0;   // PDFs keep figures and page numbers.
			$score += preg_match( '#(^|/)report/#', $n ) ? 6 : 0;
			$score += min( 10, $f['size'] / 200000 );
			if ( $score > $best_score ) {
				$best_score = $score;
				$best       = $f['path'];
			}
		}
		return $best;
	}

	/* ---------------------------------------------------------------------
	 * Extraction jobs (pulled by the external worker)
	 * ------------------------------------------------------------------ */

	public static function queue_extraction( $post_id ) {
		update_post_meta( $post_id, '_unfold_job', array( 'id' => wp_generate_uuid4(), 'queued_at' => time(), 'claimed_at' => null, 'error' => null ) );
		self::set_state( $post_id, 'queued' );
		self::launch_extractor( $post_id );
	}

	/**
	 * Start the AI reader (workers/extractor/unfold_worker.py) on this computer when a job is queued, so
	 * nothing has to keep running between uploads. It handles every waiting job, then exits.
	 * Needs UNFOLD_EXTRACT_PYTHON and UNFOLD_EXTRACT_WORKER in wp-config.php; the worker finds its
	 * own token and AI credentials (never passed through WordPress). Skipped while a worker is
	 * already polling (a separate lab server, or one started a moment ago).
	 */
	public static function launch_extractor( $post_id = 0 ) {
		if ( $post_id > 0 && getenv( 'K_SERVICE' ) && class_exists( 'Unfold_AI' ) ) {
			$ai = Unfold_AI::resolve_for_job( $post_id );
			if ( is_array( $ai ) && 'ollama' === ( $ai['provider'] ?? '' ) ) {
				return false; // Ollama runs on the external lab PC GPU worker, not inside Cloud Run.
			}
		}
		$is_win = ( 'Windows' === PHP_OS_FAMILY );
		if ( ! defined( 'UNFOLD_EXTRACT_PYTHON' ) || ! defined( 'UNFOLD_EXTRACT_WORKER' ) ) {
			return false;
		}
		if ( $is_win ? ! function_exists( 'popen' ) : ! function_exists( 'exec' ) ) {
			return false;
		}
		// When PHP may only read inside the site (open_basedir, as on WordPress Studio) it cannot look
		// at the Python files, but it can still start them.
		if ( '' === (string) ini_get( 'open_basedir' ) && ( ! is_file( UNFOLD_EXTRACT_PYTHON ) || ! is_file( UNFOLD_EXTRACT_WORKER ) ) ) {
			return false;
		}
		if ( time() - (int) get_option( 'unfold_worker_seen', 0 ) < 30 || get_transient( 'unfold_extractor_started' ) ) {
			return false;
		}
		set_transient( 'unfold_extractor_started', 1, 30 );
		$log = self::private_root() . '/extractor.log';
		if ( $is_win ) {
			$q   = static function ( $a ) {
				return '"' . str_replace( array( '"', '&', '|', '<', '>', '^', '%' ), '', (string) $a ) . '"';
			};
			$run = $q( UNFOLD_EXTRACT_PYTHON ) . ' -u ' . $q( UNFOLD_EXTRACT_WORKER ) . ' --until-empty > ' . $q( $log ) . ' 2>&1';
			$url = str_replace( array( '"', '&', '|', '<', '>', '^', '%' ), '', esc_url_raw( home_url() ) );
			pclose( popen( 'start "" /B cmd /C "set "UNFOLD_SITE=' . $url . '" && ' . $run . '"', 'r' ) ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		} else {
			$run = escapeshellarg( UNFOLD_EXTRACT_PYTHON ) . ' -u ' . escapeshellarg( UNFOLD_EXTRACT_WORKER ) . ' --until-empty > ' . escapeshellarg( $log ) . ' 2>&1';
			exec( 'UNFOLD_SITE=' . escapeshellarg( esc_url_raw( home_url() ) ) . ' nohup ' . $run . ' &' ); // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions
		}
		return true;
	}

	/** Oldest queued job, or a claimed one that timed out. Marks it claimed atomically. */
	public static function claim_job() {
		global $wpdb;
		$query = static function ( $state ) {
			return get_posts(
				array(
					'post_type'   => Unfold_Post_Type::TYPE,
					'post_status' => 'any',
					'numberposts' => 20,
					'orderby'     => 'modified',
					'order'       => 'ASC',
					'fields'      => 'ids',
					'meta_query'  => array( array( 'key' => '_unfold_state', 'value' => $state ) ), // phpcs:ignore WordPress.DB.SlowDBQuery
				)
			);
		};
		foreach ( array( 'queued', 'extracting' ) as $target_state ) {
			foreach ( $query( $target_state ) as $id ) {
				$job = get_post_meta( $id, '_unfold_job', true );
				if ( ! is_array( $job ) || empty( $job['id'] ) ) {
					continue;
				}
				if ( 'extracting' === $target_state ) {
					if ( time() - (int) ( $job['claimed_at'] ?? 0 ) < self::CLAIM_TIMEOUT ) {
						continue;
					}
					// Rotate job id so a timed-out worker cannot overwrite a newer run.
					$job['id'] = wp_generate_password( 24, false, false );
				}
				if ( isset( $wpdb ) && method_exists( $wpdb, 'query' ) ) {
					$updated = $wpdb->query(
						$wpdb->prepare(
							"UPDATE {$wpdb->postmeta} SET meta_value = %s WHERE post_id = %d AND meta_key = %s AND meta_value = %s",
							'extracting',
							absint( $id ),
							'_unfold_state',
							(string) $target_state
						)
					);
					if ( 1 !== (int) $updated ) {
						continue;
					}
					wp_cache_delete( $id, 'post_meta' );
				}
				$job['claimed_at'] = time();
				update_post_meta( $id, '_unfold_job', $job );
				self::set_state( $id, 'extracting' );
				return array( 'post_id' => $id, 'job' => $job );
			}
		}
		return null;
	}

	public static function job_matches( $post_id, $job_id ) {
		$job = get_post_meta( $post_id, '_unfold_job', true );
		return is_array( $job ) && ! empty( $job['id'] ) && hash_equals( (string) $job['id'], (string) $job_id ) && 'extracting' === self::state( $post_id );
	}

	/** Worker result: store the extracted data, attach referenced files, hand to the owner. */
	public static function complete_job( $post_id, $data, $meta ) {
		$old = Unfold_Store::get( $post_id );
		if ( is_array( $old ) && ! empty( $old['meta']['credit'] ) && is_array( $data['meta'] ?? null ) ) {
			$data['meta']['credit'] = $old['meta']['credit'];
		}
		$data['review'] = array_merge(
			is_array( $data['review'] ?? null ) ? $data['review'] : array(),
			array(
				'extraction_model'     => sanitize_text_field( $meta['model'] ?? '' ),
				'extracted_at'         => gmdate( 'Y-m-d' ),
				'student_confirmed_at' => null,
				'instructor_approved'  => false,
				'instructor_notes'     => null,
			)
		);
		$raw    = wp_json_encode( $data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		$errors = Unfold_Store::save( $post_id, $raw );

		if ( ! empty( $data['meta']['title'] ) && is_string( $data['meta']['title'] ) ) {
			wp_update_post( array( 'ID' => $post_id, 'post_title' => sanitize_text_field( $data['meta']['title'] ) ) );
		}
		$attached   = self::attach_referenced( $post_id, $data );
		$zip_purged = self::purge_project_zip( $post_id );
		if ( class_exists( 'Unfold_SimData' ) ) {
			Unfold_SimData::get( $post_id, $data );
		}
		$job      = get_post_meta( $post_id, '_unfold_job', true );
		$job      = is_array( $job ) ? $job : array();
		$job['finished_at'] = time();
		$job['usage']       = array_map( 'intval', (array) ( $meta['usage'] ?? array() ) );
		update_post_meta( $post_id, '_unfold_job', $job );
		delete_transient( 'unfold_typical_read' );
		self::log( $post_id, 'extracted', sanitize_text_field( $meta['model'] ?? '' ), array( 'attached' => $attached, 'zip_purged' => $zip_purged, 'schema_errors' => count( $errors ) ) );
		self::set_state( $post_id, 'review' );
		return array( 'errors' => $errors, 'attached' => $attached, 'zip_purged' => $zip_purged );
	}

	public static function fail_job( $post_id, $message ) {
		$job          = get_post_meta( $post_id, '_unfold_job', true );
		$job          = is_array( $job ) ? $job : array();
		$job['error'] = sanitize_text_field( $message );
		update_post_meta( $post_id, '_unfold_job', $job );
		self::set_state( $post_id, 'failed', $job['error'] );
	}

	/**
	 * Copy referenced images and CSV/TSV data files (including simulation CSVs) from
	 * the ZIP into the media library, attached to the project. Videos and core source
	 * files are intentionally skipped so server storage stays lean.
	 */
	public static function attach_referenced( $post_id, $data ) {
		$zip_file = self::zip_path( $post_id );
		if ( ! $zip_file ) {
			return 0;
		}
		$wanted = array();
		if ( is_array( $data['data_files'] ?? null ) ) {
			foreach ( $data['data_files'] as $f ) {
				if ( is_array( $f ) && isset( $f['file'] ) && is_string( $f['file'] ) ) {
					$wanted[] = $f['file'];
				}
			}
		}
		if ( is_array( $data['results']['media'] ?? null ) ) {
			foreach ( $data['results']['media'] as $m ) {
				if ( is_array( $m ) && isset( $m['file'] ) && is_string( $m['file'] ) ) {
					$wanted[] = $m['file'];
				}
			}
		}
		if ( is_array( $data['subsystems'] ?? null ) ) {
			foreach ( $data['subsystems'] as $s ) {
				if ( ! is_array( $s['sim']['data'] ?? null ) ) {
					continue;
				}
				foreach ( $s['sim']['data'] as $d ) {
					if ( is_array( $d ) && isset( $d['file'] ) && is_string( $d['file'] ) ) {
						$wanted[] = $d['file'];
					}
				}
			}
		}
		$wanted = array_filter( array_unique( array_map( 'wp_basename', $wanted ) ) );
		if ( ! $wanted ) {
			return 0;
		}
		$have = Unfold_Render::attachments( $post_id );
		if ( ! class_exists( 'ZipArchive' ) ) {
			return 0;
		}
		$zip  = new ZipArchive();
		if ( true !== $zip->open( $zip_file, ZipArchive::RDONLY ) ) {
			return 0;
		}
		require_once ABSPATH . 'wp-admin/includes/file.php';
		require_once ABSPATH . 'wp-admin/includes/media.php';
		require_once ABSPATH . 'wp-admin/includes/image.php';

		$count = 0;
		$tmp   = self::project_dir( $post_id ) . '/attach';
		wp_mkdir_p( $tmp );
		foreach ( self::manifest( $post_id )['files'] ?? array() as $f ) {
			$base       = wp_basename( $f['path'] );
			$ext        = strtolower( pathinfo( $base, PATHINFO_EXTENSION ) );
			$is_image   = ( 'image' === $f['kind'] );
			$is_csv     = ( 'data' === $f['kind'] && in_array( $ext, array( 'csv', 'tsv' ), true ) );
			if ( ! in_array( $base, $wanted, true ) || isset( $have[ $base ] ) || $f['blocked'] || $f['size'] > self::MAX_ATTACH_BYTES || ( ! $is_image && ! $is_csv ) ) {
				continue;
			}
			$type = wp_check_filetype( $base );
			if ( empty( $type['type'] ) ) {
				continue; // Not an allowed upload type in WordPress.
			}
			$stream = $zip->getStream( $f['path'] );
			if ( ! $stream ) {
				continue;
			}
			$path = $tmp . '/' . sanitize_file_name( $base );
			$out  = fopen( $path, 'wb' ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			if ( ! $out ) {
				fclose( $stream ); // phpcs:ignore WordPress.WP.AlternativeFunctions
				continue;
			}
			$written  = 0;
			$overflow = false;
			while ( ! feof( $stream ) ) {
				$chunk = fread( $stream, 65536 ); // phpcs:ignore WordPress.WP.AlternativeFunctions
				if ( false === $chunk ) {
					$overflow = true;
					break;
				}
				$written += strlen( $chunk );
				if ( $written > self::MAX_ATTACH_BYTES ) {
					$overflow = true;
					break;
				}
				if ( '' !== $chunk && false === fwrite( $out, $chunk ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions
					$overflow = true;
					break;
				}
			}
			fclose( $stream ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			fclose( $out ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			if ( $overflow ) {
				if ( is_file( $path ) ) {
					wp_delete_file( $path );
				}
				continue;
			}
			$id = media_handle_sideload( array( 'name' => $base, 'tmp_name' => $path ), $post_id );
			if ( ! is_wp_error( $id ) ) {
				update_post_meta( $id, '_unfold_source_name', $base ); // WordPress may rename duplicates (file-2.png).
				$have[ $base ] = get_post( $id );
				$count++;
			} elseif ( is_file( $path ) ) {
				wp_delete_file( $path );
			}
		}
		$zip->close();
		@rmdir( $tmp ); // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
		if ( $count > 0 ) {
			Unfold_Render::clear_attachments_cache( $post_id );
		}
		return $count;
	}

	/** Video formats web browsers cannot play. */
	const UNPLAYABLE_VIDEO = array( 'avi', 'mkv', 'wmv', 'flv', 'mpg', 'mpeg', '3gp' );

	/**
	 * Why a figure or video listed in results.media is not shown (or may not play), by file name.
	 * Read from the ZIP inventory, so it stays right after the owner edits the list.
	 *
	 * @return array file name => plain explanation
	 */
	public static function media_notes( $post_id, $data ) {
		if ( ! is_array( $data['results']['media'] ?? null ) ) {
			return array();
		}
		$have  = Unfold_Render::attachments( $post_id );
		$files = array();
		foreach ( self::manifest( $post_id )['files'] ?? array() as $f ) {
			$files[ wp_basename( $f['path'] ) ] = $f;
		}
		$notes = array();
		foreach ( $data['results']['media'] as $m ) {
			if ( ! is_array( $m ) || ! is_string( $m['file'] ?? null ) ) {
				continue;
			}
			$name = wp_basename( $m['file'] );
			if ( '' === $name ) {
				continue;
			}
			$ext = strtolower( pathinfo( $name, PATHINFO_EXTENSION ) );
			if ( isset( $have[ $name ] ) ) {
				if ( 'mov' === $ext ) {
					$notes[ $name ] = __( 'MOV videos may not play in every browser. MP4 is the safest format.', 'unfold' );
				}
				continue;
			}
			$f = $files[ $name ] ?? null;
			if ( ! $f ) {
				$notes[ $name ] = __( 'Not found in the ZIP. Check the file name.', 'unfold' );
			} elseif ( 'video' === $f['kind'] || in_array( $ext, self::UNPLAYABLE_VIDEO, true ) ) {
				$notes[ $name ] = __( 'Videos are not stored on the server to save space (only images and CSV data files are kept).', 'unfold' );
			} elseif ( ! empty( $f['blocked'] ) || 'image' !== $f['kind'] ) {
				$notes[ $name ] = __( 'Not an image Unfold can show (PNG, JPG, GIF, WebP).', 'unfold' );
			} elseif ( $f['size'] > self::MAX_ATTACH_BYTES ) {
				/* translators: 1: file size in MB, 2: limit in MB */
				$notes[ $name ] = sprintf( __( 'Too large to show (%1$s MB, the limit is %2$s MB). Upload a smaller image.', 'unfold' ), number_format_i18n( $f['size'] / 1048576, 1 ), (int) ( self::MAX_ATTACH_BYTES / 1048576 ) );
			} else {
				$notes[ $name ] = __( 'Not copied from the ZIP yet. It is copied when the AI reader finishes.', 'unfold' );
			}
		}
		return $notes;
	}

	public static function manifest( $post_id ) {
		$m = get_post_meta( $post_id, '_unfold_manifest', true );
		return is_array( $m ) ? $m : array( 'files' => array(), 'totals' => array() );
	}

	/* ---------------------------------------------------------------------
	 * Owner & instructor actions
	 * ------------------------------------------------------------------ */

	private static function is_structurally_valid_project( $data ) {
		return is_array( $data )
			&& is_array( $data['meta'] ?? null )
			&& ! empty( $data['meta']['title'] )
			&& is_string( $data['meta']['title'] )
			&& is_array( $data['subsystems'] ?? null );
	}

	public static function submit( $post_id, $reviewer_id = null ) {
		if ( null !== $reviewer_id ) {
			$assigned = self::set_reviewer( $post_id, (int) $reviewer_id );
			if ( is_wp_error( $assigned ) ) {
				return $assigned;
			}
		}
		$data = Unfold_Store::get( $post_id );
		if ( ! $data ) {
			$decoded = json_decode( Unfold_Store::get_raw( $post_id ), true );
			$data    = is_array( $decoded ) ? $decoded : null;
		}
		if ( ! self::is_structurally_valid_project( $data ) ) {
			return new WP_Error( 'unfold_invalid', __( 'Fix the problems in the form before submitting.', 'unfold' ), array( 'status' => 400 ) );
		}
		if ( ! isset( $data['review'] ) || ! is_array( $data['review'] ) ) {
			$data['review'] = array();
		}
		$data['review']['student_confirmed_at'] = gmdate( 'Y-m-d' );
		$encoded                                = wp_json_encode( $data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		$errors                                 = Unfold_Store::save( $post_id, $encoded );
		if ( $errors && null === Unfold_Store::get( $post_id ) ) {
			// Allow non-blocking review notes (e.g. long meta.question) while keeping structural keys intact.
			update_post_meta( $post_id, UNFOLD_META_JSON, wp_slash( wp_json_encode( $data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES ) ) );
		}
		// Projects authored by an instructor/reviewer skip the pending-review queue and publish directly.
		if ( self::author_is_reviewer( $post_id ) || ( self::is_owner( $post_id ) && current_user_can( Unfold_Accounts::CAP_REVIEW ) ) ) {
			return self::review( $post_id, 'approve', '', true );
		}
		self::set_state( $post_id, 'submitted' );
		return true;
	}

	public static function review( $post_id, $decision, $note, $from_submit = false ) {
		if ( get_current_user_id() && ! self::can_review( $post_id ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'This project is assigned to another instructor.', 'unfold' ), array( 'status' => 403 ) );
		}
		$cur_state = self::state( $post_id );
		$data      = Unfold_Store::get( $post_id );
		if ( ! $data ) {
			$decoded = json_decode( Unfold_Store::get_raw( $post_id ), true );
			$data    = is_array( $decoded ) ? $decoded : null;
		}
		if ( 'approve' === $decision ) {
			if ( ! ( 'submitted' === $cur_state || ( $from_submit && in_array( $cur_state, array( 'review', 'changes' ), true ) ) ) ) {
				return new WP_Error( 'unfold_state', __( 'Only submitted projects can be approved.', 'unfold' ), array( 'status' => 409 ) );
			}
			if ( ! self::is_structurally_valid_project( $data ) ) {
				return new WP_Error( 'unfold_invalid', __( 'The project data is incomplete and cannot be published.', 'unfold' ), array( 'status' => 400 ) );
			}
			if ( ! isset( $data['review'] ) || ! is_array( $data['review'] ) ) {
				$data['review'] = array();
			}
			$data['review']['instructor_approved'] = true;
			$data['review']['instructor_notes']    = $note ?: ( $data['review']['instructor_notes'] ?? null );
			$encoded                               = wp_json_encode( $data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
			$errors                                = Unfold_Store::save( $post_id, $encoded );
			if ( $errors && null === Unfold_Store::get( $post_id ) ) {
				update_post_meta( $post_id, UNFOLD_META_JSON, wp_slash( wp_json_encode( $data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES ) ) );
			}
			self::log( $post_id, 'review', $note, array( 'decision' => 'approve' ) );
			self::set_state( $post_id, 'approved', $note );
		} elseif ( 'changes' === $decision ) {
			if ( 'submitted' !== $cur_state ) {
				return new WP_Error( 'unfold_state', __( 'Only submitted projects can be returned for changes.', 'unfold' ), array( 'status' => 409 ) );
			}
			if ( '' === trim( $note ) ) {
				return new WP_Error( 'unfold_note', __( 'Write what needs to change.', 'unfold' ), array( 'status' => 400 ) );
			}
			if ( is_array( $data ) ) {
				if ( ! isset( $data['review'] ) || ! is_array( $data['review'] ) ) {
					$data['review'] = array();
				}
				$data['review']['instructor_approved'] = false;
				Unfold_Store::save( $post_id, wp_json_encode( $data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES ) );
			}
			self::log( $post_id, 'review', $note, array( 'decision' => 'changes' ) );
			self::set_state( $post_id, 'changes', $note );
		} elseif ( 'unpublish' === $decision ) {
			if ( 'approved' !== $cur_state ) {
				return new WP_Error( 'unfold_state', __( 'Only published projects can be taken offline.', 'unfold' ), array( 'status' => 409 ) );
			}
			if ( is_array( $data ) ) {
				if ( ! isset( $data['review'] ) || ! is_array( $data['review'] ) ) {
					$data['review'] = array();
				}
				$data['review']['instructor_approved'] = false;
				$encoded                               = wp_json_encode( $data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
				$errors                                = Unfold_Store::save( $post_id, $encoded );
				if ( $errors && self::is_structurally_valid_project( $data ) ) {
					update_post_meta( $post_id, UNFOLD_META_JSON, wp_slash( wp_json_encode( $data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES ) ) );
				}
			}
			self::log( $post_id, 'review', $note, array( 'decision' => 'unpublish' ) );
			self::set_state( $post_id, 'changes', $note ?: __( 'Unpublished by the instructor.', 'unfold' ) );
		} else {
			return new WP_Error( 'unfold_decision', __( 'Unknown decision.', 'unfold' ), array( 'status' => 400 ) );
		}
		return true;
	}

	/** Latest note from an instructor asking for changes. */
	public static function last_review_note( $post_id ) {
		foreach ( array_reverse( self::events( $post_id ) ) as $e ) {
			if ( 'review' === $e['action'] ) {
				return $e;
			}
		}
		return null;
	}

	/** Build a ZIP-aware prompt listing exact uploaded images, CSV headers, and simulation rules for external AI chat. */
	public static function chat_extraction_prompt( $post_id = 0 ) {
		$prompt = <<<'PROMPT'
Read the attached engineering project report (and use the <project_files> inventory below if provided) and extract it into ONE valid JSON object matching Unfold schema_version "0.2".
Rules:
1. Reply with ONE JSON object ONLY (no prose, no explanations). Do not invent or guess any number: use null if unstated and mark every extracted status as "extracted".
2. Plain text fields (meta.title, meta.question, meta.short_description, goal.problem_statement, environment.scenario, subsystems[].description, subsystems[].plain, subsystems[].method) MUST be plain strings (never {value, source_ref, status} objects).
3. Tracked numeric fields (meta.headline.before/after, meta.platform.vehicle_count, goal.success_criteria[].target, sensors[].rate_hz, subsystems[].rate_hz, subsystems[].parameters[].value, data_files[].sample_rate_hz, results.metrics[].value) MUST be objects: { "value": number_or_null, "source_ref": "p. 1", "status": "extracted" }.
4. Only reference exact file paths that appear in <project_files> (if <project_files> is absent, use [] for data_files, media, and code_files). Put real experimental figures in results.media, real CSV logs in data_files, and real code in subsystems[].code_files.
5. Valid enum values:
   - meta.platform.mode: "qlabs_sim" | "physical_qcar2" | "both" | null
   - meta.platform.software_stack: array of "python" | "matlab_simulink" | "ros2" | "other"
   - environment.map_source: "qlabs_builtin" | "custom" | "physical_track" | "other" | null
   - environment.obstacles: "static" | "dynamic" | "both" | "none" | null
   - sensors[].type: "lidar" | "rgb_camera" | "depth_camera" | "imu" | "wheel_encoder" | "other"
   - subsystems[].category: "perception" | "localization" | "planning" | "control" | "task_allocation" | "fleet_coordination" | "communication" | "other"
   - subsystems[].on: array of "chassis" | "wheels" | "servo" | "motor" | "encoder" | "battery" | "board" | "imu" | "compute" | "lidar" | "depth" | "csi" | "lights" | "wifi"
6. Interactive simulation field ("sim") on QCar 2 subsystems when a matching template fits:
   - "path_follow" (lateral steering / Stanley / bias compensation): inputs include k, v_soft, dmax, b, bhat, ref_off, corridor, duration, wheelbase, v_ref; data uses role "route" (["x_m","y_m"]), optional "speed" (["t","v_meas"]), and "run" (["t","e_truth"] with "set": [{ "name": "b", "value": ... }, { "name": "bhat", "value": ... }]).
   - "speed_loop" (longitudinal PI / cruise control): inputs include v_ref, kp, ki, umax; data uses role "run" (["t","v_meas"]).
   - "lidar_aeb" (LiDAR obstacle detection & emergency braking): inputs include v_init, d_obs, d_stop, a_brake, latency, noise; optional data role "run" (["t","dist"]).
   - "vision_gate" (camera sign/traffic-light/YOLO perception + temporal voting): inputs include conf_thresh, confirm_frames, fps, blur, v_car; optional data role "run" (["t","conf"]).
   - "lane_keep" (vision lane keeping / pure pursuit): inputs include lookahead, k_lat, lane_width, v_ref, occlusion, cam_bias; optional data role "run" (["t","e_lat"]).
   - "localization_ekf" (odometry / IMU / LiDAR EKF drift): inputs include wheel_slip, imu_bias, scan_rate, scan_drop, r_meas; optional "route" and "run" (["t","err"]).
   - "mission_fsm" (intersection / stop-sign / traffic-light FSM): inputs include v_approach, d_stop_line, stop_hold, signal_delay, a_brake, red_duration; optional data role "run" (["t","v"]).
   - For parameters inside "sim.inputs": each item is { "name": "...", "value": { "value": ..., "source_ref": "p. 1", "status": "extracted" } }. Use type "data_backed" when matching CSV data rows are given, else "conceptual"; set "student_approved": false. Otherwise set "sim": null.
7. Exact JSON structure:
{
  "schema_version": "0.2",
  "meta": {
    "title": "Project title",
    "credit": null,
    "question": "Short engineering question under 90 chars ending with ?",
    "headline": { "label": "Metric name", "before": { "value": 0, "source_ref": "p. 1", "status": "extracted" }, "after": { "value": 0, "source_ref": "p. 1", "status": "extracted" }, "unit": "m" },
    "short_description": "2-4 sentence plain summary of the project and findings.",
    "platform": { "mode": "qlabs_sim", "vehicle_count": { "value": 1, "source_ref": "p. 1", "status": "extracted" }, "software_stack": ["python"] },
    "keywords": ["Autonomous Vehicle", "QCar 2"]
  },
  "goal": {
    "problem_statement": "...",
    "objectives": ["..."],
    "success_criteria": [{ "metric": "...", "target": { "value": 0, "source_ref": "p. 1", "status": "extracted" }, "unit": "..." }]
  },
  "environment": { "scenario": "...", "map_source": "qlabs_builtin", "map_file": null, "obstacles": "none", "other_agents": null },
  "sensors": [{ "type": "rgb_camera", "purpose": "...", "rate_hz": { "value": null, "source_ref": null, "status": "extracted" }, "used_by": ["sub_id"] }],
  "subsystems": [{
    "id": "lowercase_slug",
    "name": "1-3 Words",
    "plain": "Short description under 10 words.",
    "on": ["compute"],
    "category": "control",
    "description": "2-4 sentence technical explanation.",
    "inputs": [{ "name": "signal_in", "unit": null, "from": null }],
    "outputs": [{ "name": "signal_out", "unit": null, "to": null }],
    "method": "Algorithm or controller name",
    "equations": ["u(t) = K_p e(t)"],
    "parameters": [{ "name": "param_name", "value": 0, "unit": null, "source_ref": "p. 2", "status": "extracted" }],
    "rate_hz": { "value": null, "source_ref": null, "status": "extracted" },
    "code_files": [],
    "sim": null
  }],
  "connections": [{ "from": "sub_a", "to": "sub_b", "signal": "signal_name" }],
  "data_files": [{ "file": "exact/path.csv", "description": "...", "subsystem": "sub_id", "format": "csv", "sample_rate_hz": { "value": null, "source_ref": null, "status": "extracted" }, "columns": [{ "name": "t", "unit": "s" }] }],
  "results": {
    "metrics": [{ "metric": "...", "value": { "value": 0, "source_ref": "p. 1", "status": "extracted" }, "unit": "...", "conditions": null }],
    "media": [{ "file": "exact/figure.png", "caption": "...", "part": "sub_id" }],
    "limitations": [],
    "future_work": []
  }
}
If meta.headline has no quantitative before/after comparison in the report, set "headline": null.
PROMPT;

		$post_id = absint( $post_id );
		if ( $post_id <= 0 ) {
			return $prompt;
		}
		$man   = self::manifest( $post_id );
		$files = is_array( $man['files'] ?? null ) ? $man['files'] : array();
		if ( ! $files ) {
			return $prompt;
		}

		$images = array();
		$data   = array();
		$codes  = array();
		foreach ( $files as $f ) {
			if ( ! empty( $f['blocked'] ) || empty( $f['path'] ) ) {
				continue;
			}
			$p    = (string) $f['path'];
			$kind = (string) ( $f['kind'] ?? 'other' );
			if ( 'image' === $kind ) {
				$images[] = $p;
			} elseif ( 'data' === $kind && preg_match( '/\.(csv|tsv|json)$/i', $p ) ) {
				$data[] = $p;
			} elseif ( 'code' === $kind && ! preg_match( '#(^|/)(reference|references|papers|vendor|tests)/#i', $p ) ) {
				$codes[] = $p;
			}
		}

		usort(
			$data,
			static function ( $a, $b ) {
				$score = static function ( $p ) {
					$low = strtolower( $p );
					$s   = 0;
					$s  += preg_match( '/reference_path|route|waypoints/', $low ) ? -40 : 0;
					$s  += preg_match( '/m01_[ab]|summary|nominal|calib|p8_config/', $low ) ? -25 : 0;
					$s  += preg_match( '/control|config/', $low ) ? -10 : 0;
					$s  += preg_match( '/(?:^|\/)m(0[2-9]|[1-9]\d)_|attempts|\/dev\//', $low ) ? 15 : 0;
					$s  += preg_match( '/_truth\.csv$/', $low ) ? 8 : 0;
					return $s;
				};
				$sa = $score( $a );
				$sb = $score( $b );
				return $sa !== $sb ? ( $sa <=> $sb ) : strcmp( $a, $b );
			}
		);

		$headers  = array();
		$zip_file = self::zip_path( $post_id );
		if ( $zip_file && class_exists( 'ZipArchive' ) ) {
			$zip = new ZipArchive();
			if ( true === $zip->open( $zip_file, ZipArchive::RDONLY ) ) {
				foreach ( array_slice( $data, 0, 20 ) as $dp ) {
					if ( ! preg_match( '/\.(csv|tsv)$/i', $dp ) ) {
						continue;
					}
					$stream = $zip->getStream( $dp );
					if ( $stream ) {
						$line = fgets( $stream, 1024 );
						fclose( $stream ); // phpcs:ignore WordPress.WP.AlternativeFunctions
						if ( is_string( $line ) && '' !== trim( $line ) ) {
							$headers[ $dp ] = trim( $line );
						}
					}
				}
				$zip->close();
			}
		}

		$inv   = array( "\n<project_files>" );
		$rep   = (string) get_post_meta( $post_id, '_unfold_report', true );
		if ( $rep ) {
			$inv[] = 'Primary report: ' . $rep;
		}
		if ( $images ) {
			$inv[] = 'Images (use exact path in results.media[].file):';
			foreach ( array_slice( $images, 0, 25 ) as $im ) {
				$inv[] = '  - ' . $im;
			}
		}
		if ( $data ) {
			$inv[] = 'Data files (use exact path in data_files[].file and subsystems[].sim.data[].file):';
			foreach ( array_slice( $data, 0, 20 ) as $dp ) {
				$inv[] = '  - ' . $dp . ( isset( $headers[ $dp ] ) ? '  [columns: ' . $headers[ $dp ] . ']' : '' );
			}
		}
		if ( $codes ) {
			$inv[] = 'Code files (use exact path in subsystems[].code_files):';
			foreach ( array_slice( $codes, 0, 15 ) as $cp ) {
				$inv[] = '  - ' . $cp;
			}
		}
		$inv[] = '</project_files>';
		return $prompt . "\n" . implode( "\n", $inv );
	}

	/** Unwrap accidental {value, source_ref, status} wrappers on plain text fields. */
	private static function unwrap_text_value( $val ) {
		if ( is_array( $val ) && array_key_exists( 'value', $val ) ) {
			$val = $val['value'];
		}
		if ( is_string( $val ) ) {
			$t = trim( $val );
			return '' !== $t ? $t : null;
		}
		return ( is_int( $val ) || is_float( $val ) ) ? (string) $val : null;
	}

	/** Coerce a bare number or tracked-value array into {value, source_ref, status}. */
	private static function coerce_tracked_number( $val, $int_only = false ) {
		$empty = array( 'value' => null, 'source_ref' => null, 'status' => 'extracted' );
		if ( is_array( $val ) ) {
			$v   = $val['value'] ?? null;
			$num = ( is_int( $v ) || is_float( $v ) || ( is_string( $v ) && is_numeric( trim( $v ) ) ) )
				? ( $int_only ? (int) $v : (float) $v )
				: null;
			$ref = isset( $val['source_ref'] ) && is_string( $val['source_ref'] ) && '' !== trim( $val['source_ref'] ) ? trim( $val['source_ref'] ) : null;
			$st  = in_array( $val['status'] ?? '', array( 'extracted', 'confirmed', 'missing', 'not_applicable' ), true ) ? $val['status'] : 'extracted';
			return array( 'value' => null === $num ? null : $num, 'source_ref' => $ref, 'status' => $st );
		}
		if ( is_int( $val ) || is_float( $val ) || ( is_string( $val ) && is_numeric( trim( $val ) ) ) ) {
			return array( 'value' => $int_only ? (int) $val : (float) $val, 'source_ref' => null, 'status' => 'extracted' );
		}
		return $empty;
	}

	/**
	 * Import pasted JSON produced by a student's external AI chat session (ChatGPT/Claude/Gemini) into a Review draft.
	 */
	public static function import_chat_json( $raw_text, $post_id = 0 ) {
		$clean = trim( (string) $raw_text );
		$clean = preg_replace( '#<think>.*?</think>#is', '', $clean );
		if ( preg_match( '/```(?:json)?\s*(\{.*\})\s*```/is', $clean, $m ) ) {
			$clean = $m[1];
		} else {
			$start = strpos( $clean, '{' );
			$end   = strrpos( $clean, '}' );
			if ( false !== $start && false !== $end && $end > $start ) {
				$clean = substr( $clean, $start, $end - $start + 1 );
			}
		}
		$data = json_decode( $clean, true );
		if ( ! is_array( $data ) || empty( $data ) ) {
			return new WP_Error( 'unfold_json', __( 'Could not read a valid JSON object from the pasted text. Copy the JSON block from your AI chat and try again.', 'unfold' ), array( 'status' => 400 ) );
		}

		$data['schema_version'] = in_array( (string) ( $data['schema_version'] ?? '' ), array( '0.1', '0.2' ), true ) ? (string) $data['schema_version'] : '0.2';
		if ( ! isset( $data['meta'] ) || ! is_array( $data['meta'] ) ) {
			$data['meta'] = array();
		}
		foreach ( array( 'title', 'credit', 'question', 'short_description' ) as $mk ) {
			if ( array_key_exists( $mk, $data['meta'] ) ) {
				$data['meta'][ $mk ] = self::unwrap_text_value( $data['meta'][ $mk ] );
			}
		}
		$title = sanitize_text_field( (string) ( $data['meta']['title'] ?? '' ) );
		if ( '' === $title ) {
			$title                = __( 'Imported project', 'unfold' );
			$data['meta']['title'] = $title;
		}
		if ( isset( $data['meta']['headline'] ) && is_array( $data['meta']['headline'] ) ) {
			$data['meta']['headline']['label']  = self::unwrap_text_value( $data['meta']['headline']['label'] ?? null ) ?? 'Headline';
			$data['meta']['headline']['unit']   = self::unwrap_text_value( $data['meta']['headline']['unit'] ?? null );
			$data['meta']['headline']['before'] = self::coerce_tracked_number( $data['meta']['headline']['before'] ?? null );
			$data['meta']['headline']['after']  = self::coerce_tracked_number( $data['meta']['headline']['after'] ?? null );
		}
		if ( ! isset( $data['meta']['platform'] ) || ! is_array( $data['meta']['platform'] ) ) {
			$data['meta']['platform'] = array( 'mode' => null, 'vehicle_count' => self::coerce_tracked_number( null, true ), 'software_stack' => array() );
		} else {
			$data['meta']['platform']['vehicle_count'] = self::coerce_tracked_number( $data['meta']['platform']['vehicle_count'] ?? null, true );
		}

		if ( ! isset( $data['goal'] ) || ! is_array( $data['goal'] ) ) {
			$data['goal'] = array( 'problem_statement' => null, 'objectives' => array(), 'success_criteria' => array() );
		} else {
			if ( array_key_exists( 'problem_statement', $data['goal'] ) ) {
				$data['goal']['problem_statement'] = self::unwrap_text_value( $data['goal']['problem_statement'] );
			}
			$crit = array();
			foreach ( (array) ( $data['goal']['success_criteria'] ?? array() ) as $sc ) {
				if ( is_string( $sc ) && '' !== trim( $sc ) ) {
					$crit[] = array( 'metric' => trim( $sc ), 'target' => self::coerce_tracked_number( null ), 'unit' => null );
				} elseif ( is_array( $sc ) && '' !== trim( (string) ( $sc['metric'] ?? '' ) ) ) {
					$crit[] = array(
						'metric' => trim( (string) $sc['metric'] ),
						'target' => self::coerce_tracked_number( $sc['target'] ?? null ),
						'unit'   => self::unwrap_text_value( $sc['unit'] ?? null ),
					);
				}
			}
			$data['goal']['success_criteria'] = $crit;
		}
		if ( ! isset( $data['environment'] ) || ! is_array( $data['environment'] ) ) {
			$data['environment'] = array( 'scenario' => null, 'map_source' => null, 'map_file' => null, 'obstacles' => null, 'other_agents' => null );
		} elseif ( array_key_exists( 'scenario', $data['environment'] ) ) {
			$data['environment']['scenario'] = self::unwrap_text_value( $data['environment']['scenario'] );
		}
		foreach ( array( 'sensors', 'subsystems', 'connections', 'data_files' ) as $arr_k ) {
			if ( ! isset( $data[ $arr_k ] ) || ! is_array( $data[ $arr_k ] ) ) {
				$data[ $arr_k ] = array();
			}
		}
		if ( ! isset( $data['results'] ) || ! is_array( $data['results'] ) ) {
			$data['results'] = array( 'metrics' => array(), 'media' => array(), 'limitations' => array(), 'future_work' => array() );
		}

		$valid_sub_ids = array();
		foreach ( $data['subsystems'] as $idx => $sub ) {
			if ( ! is_array( $sub ) ) {
				unset( $data['subsystems'][ $idx ] );
				continue;
			}
			foreach ( array( 'plain', 'description', 'method' ) as $sk ) {
				if ( array_key_exists( $sk, $sub ) ) {
					$data['subsystems'][ $idx ][ $sk ] = self::unwrap_text_value( $sub[ $sk ] );
				}
			}
			$data['subsystems'][ $idx ]['rate_hz'] = self::coerce_tracked_number( $sub['rate_hz'] ?? null );
			foreach ( array( 'inputs' => 'from', 'outputs' => 'to' ) as $io_k => $dir_k ) {
				$norm_io = array();
				foreach ( (array) ( $sub[ $io_k ] ?? array() ) as $item ) {
					if ( is_string( $item ) && '' !== trim( $item ) ) {
						$norm_io[] = array( 'name' => trim( $item ), 'unit' => null, $dir_k => null );
					} elseif ( is_array( $item ) && '' !== trim( (string) ( $item['name'] ?? '' ) ) ) {
						$norm_io[] = array(
							'name' => trim( (string) $item['name'] ),
							'unit' => self::unwrap_text_value( $item['unit'] ?? null ),
							$dir_k => self::unwrap_text_value( $item[ $dir_k ] ?? null ),
						);
					}
				}
				$data['subsystems'][ $idx ][ $io_k ] = $norm_io;
			}
			$norm_p = array();
			foreach ( (array) ( $sub['parameters'] ?? array() ) as $pm ) {
				if ( ! is_array( $pm ) || '' === trim( (string) ( $pm['name'] ?? '' ) ) ) {
					continue;
				}
				$coerced  = self::coerce_tracked_number( $pm );
				$norm_p[] = array(
					'name'       => trim( (string) $pm['name'] ),
					'value'      => $coerced['value'],
					'unit'       => self::unwrap_text_value( $pm['unit'] ?? null ),
					'source_ref' => $coerced['source_ref'],
					'status'     => $coerced['status'],
				);
			}
			$data['subsystems'][ $idx ]['parameters'] = $norm_p;
			if ( ! empty( $sub['id'] ) && is_string( $sub['id'] ) ) {
				$valid_sub_ids[] = $sub['id'];
			}
		}
		$data['subsystems'] = array_values( $data['subsystems'] );

		foreach ( $data['sensors'] as $si => $sr ) {
			if ( ! is_array( $sr ) ) {
				unset( $data['sensors'][ $si ] );
				continue;
			}
			$data['sensors'][ $si ]['rate_hz'] = self::coerce_tracked_number( $sr['rate_hz'] ?? null );
			$data['sensors'][ $si ]['used_by'] = array_values(
				array_filter(
					(array) ( $sr['used_by'] ?? array() ),
					static function ( $uid ) use ( $valid_sub_ids ) {
						return is_string( $uid ) && in_array( $uid, $valid_sub_ids, true );
					}
				)
			);
		}
		$data['sensors'] = array_values( $data['sensors'] );

		$data['connections'] = array_values(
			array_filter(
				$data['connections'],
				static function ( $c ) use ( $valid_sub_ids ) {
					return is_array( $c ) && in_array( $c['from'] ?? '', $valid_sub_ids, true ) && in_array( $c['to'] ?? '', $valid_sub_ids, true );
				}
			)
		);
		foreach ( $data['data_files'] as $di => $df ) {
			if ( ! is_array( $df ) ) {
				unset( $data['data_files'][ $di ] );
				continue;
			}
			$data['data_files'][ $di ]['sample_rate_hz'] = self::coerce_tracked_number( $df['sample_rate_hz'] ?? null );
			if ( ! in_array( $df['subsystem'] ?? '', $valid_sub_ids, true ) ) {
				$data['data_files'][ $di ]['subsystem'] = null;
			}
		}
		$data['data_files'] = array_values( $data['data_files'] );

		foreach ( (array) ( $data['results']['metrics'] ?? array() ) as $mi => $mt ) {
			if ( is_array( $mt ) ) {
				$data['results']['metrics'][ $mi ]['value'] = self::coerce_tracked_number( $mt['value'] ?? null );
			}
		}
		foreach ( (array) ( $data['results']['media'] ?? array() ) as $mi => $md ) {
			if ( is_array( $md ) && ! in_array( $md['part'] ?? '', $valid_sub_ids, true ) ) {
				$data['results']['media'][ $mi ]['part'] = null;
			}
		}

		$data['review'] = array( 'instructor_approved' => false );

		if ( $post_id ) {
			if ( ! self::can_edit( $post_id ) ) {
				return new WP_Error( 'unfold_forbidden', __( 'This project is locked and cannot be replaced.', 'unfold' ), array( 'status' => 403 ) );
			}
			wp_update_post( array( 'ID' => $post_id, 'post_title' => $title ) );
		} else {
			$post_id = wp_insert_post(
				array(
					'post_type'   => Unfold_Post_Type::TYPE,
					'post_status' => 'draft',
					'post_title'  => $title,
					'post_author' => get_current_user_id(),
				),
				true
			);
			if ( is_wp_error( $post_id ) ) {
				return $post_id;
			}
		}

		$encoded = wp_json_encode( $data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		Unfold_Store::save( $post_id, $encoded );
		self::log( $post_id, 'import_json', 'Imported JSON from AI chat', array( 'chars' => strlen( $encoded ) ) );
		self::set_state( $post_id, 'review', __( 'Imported from AI chat.', 'unfold' ) );
		self::attach_referenced( $post_id, $data );
		if ( class_exists( 'Unfold_SimData' ) ) {
			Unfold_SimData::get( $post_id, $data );
		}
		return $post_id;
	}
}
