<?php
/**
 * Recorded data for simulation templates, read from the project's ZIP (while present)
 * or from the CSV/TSV files copied into the project's Media Library attachments.
 *
 * Each subsystem's sim.data names a CSV file and the columns to use. This class
 * extracts those columns, keeps at most MAX_POINTS rows, and caches the result in post
 * meta keyed by a hash of the sim blocks and backing data sources, so a page view
 * never reopens the ZIP or re-parses the CSVs.
 */

defined( 'ABSPATH' ) || exit;

class Unfold_SimData {

	const MAX_POINTS = 1800;
	const MAX_FILE   = 20 * 1048576;

	/** Subsystems that use a simulation template. */
	public static function template_parts( $data ) {
		return array_values(
			array_filter(
				$data['subsystems'] ?? array(),
				static function ( $s ) {
					return ! empty( $s['sim']['template'] );
				}
			)
		);
	}

	/** @return array subsystem id => list of { role, label, set, cols: { name: values[] }, error? } */
	public static function get( $post_id, $data ) {
		$parts = self::template_parts( $data );
		if ( ! $parts ) {
			return array();
		}
		$zip_path  = Unfold_Workflow::zip_path( $post_id );
		$zip_mtime = ( $zip_path && is_file( $zip_path ) ) ? (string) filemtime( $zip_path ) : '';
		$att_sig   = self::attachment_signature( $post_id, $parts );
		$hash      = md5( wp_json_encode( wp_list_pluck( $parts, 'sim' ) ) . filemtime( __FILE__ ) . $zip_mtime . '|' . $att_sig );
		$cache = get_post_meta( $post_id, '_unfold_simdata', true );
		if ( is_array( $cache ) && ( $cache['hash'] ?? '' ) === $hash ) {
			return $cache['data'];
		}
		$out = self::build( $post_id, $parts );
		update_post_meta( $post_id, '_unfold_simdata', array( 'hash' => $hash, 'data' => $out ) );
		return $out;
	}

	/** Fingerprint of attached CSV files referenced by sim.data so cache stays valid after upload.zip is purged. */
	private static function attachment_signature( $post_id, $parts ) {
		if ( ! class_exists( 'Unfold_Render' ) || ! function_exists( 'get_attached_file' ) ) {
			return '';
		}
		$have = Unfold_Render::attachments( $post_id );
		if ( ! $have ) {
			return '';
		}
		$sigs = array();
		foreach ( $parts as $s ) {
			foreach ( $s['sim']['data'] ?? array() as $d ) {
				$base = wp_basename( (string) ( $d['file'] ?? '' ) );
				if ( '' !== $base && isset( $have[ $base ] ) ) {
					$att  = $have[ $base ];
					$path = get_attached_file( $att->ID );
					$mt   = ( $path && is_file( $path ) ) ? (string) filemtime( $path ) : '';
					$sigs[ $base ] = $att->ID . ':' . $mt;
				}
			}
		}
		ksort( $sigs );
		return wp_json_encode( $sigs );
	}

	private static function build( $post_id, $parts ) {
		$zip_path = Unfold_Workflow::zip_path( $post_id );
		$zip      = null;
		if ( $zip_path && class_exists( 'ZipArchive' ) ) {
			$zip = new ZipArchive();
			if ( true !== $zip->open( $zip_path, ZipArchive::RDONLY ) ) {
				$zip = null;
			}
		}
		$have = class_exists( 'Unfold_Render' ) ? Unfold_Render::attachments( $post_id ) : array();
		$out  = array();
		foreach ( $parts as $s ) {
			$streams = array();
			foreach ( $s['sim']['data'] ?? array() as $d ) {
				$item = array(
					'role'  => $d['role'],
					'label' => $d['label'] ?? null,
					'set'   => $d['set'] ?? array(),
					'cols'  => array(),
				);
				$csv = $zip ? self::read( $zip, $d['file'] ) : null;
				if ( null === $csv ) {
					$csv = self::read_attachment( $have, $d['file'] );
				}
				if ( null === $csv ) {
					$item['error'] = sprintf( 'CSV data file not found: %s', $d['file'] );
				} else {
					$item = array_merge( $item, self::columns( $csv, $d['columns'] ) );
				}
				$streams[] = $item;
			}
			$out[ $s['id'] ] = $streams;
		}
		if ( $zip ) {
			$zip->close();
		}
		return $out;
	}

	/** Reads a CSV/TSV file from the project's Media Library attachments when upload.zip has been purged. */
	private static function read_attachment( $attachments, $name ) {
		if ( ! $attachments || ! function_exists( 'get_attached_file' ) ) {
			return null;
		}
		$base = wp_basename( str_replace( '\\', '/', (string) $name ) );
		if ( '' === $base || ! isset( $attachments[ $base ] ) ) {
			return null;
		}
		$path = get_attached_file( $attachments[ $base ]->ID );
		if ( ! $path || ! is_file( $path ) || filesize( $path ) > self::MAX_FILE ) {
			return null;
		}
		$raw = file_get_contents( $path ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		return false === $raw ? null : $raw;
	}

	/** Reads one file from the ZIP by its path, or by its file name if the path is not exact. */
	private static function read( ZipArchive $zip, $name ) {
		$name = ltrim( str_replace( '\\', '/', (string) $name ), '/' );
		$idx  = $zip->locateName( $name );
		if ( false === $idx ) {
			$idx = $zip->locateName( basename( $name ), ZipArchive::FL_NODIR );
		}
		if ( false === $idx ) {
			return null;
		}
		$stat = $zip->statIndex( $idx );
		if ( ! $stat || $stat['size'] > self::MAX_FILE ) {
			return null;
		}
		$stream = $zip->getStream( $stat['name'] );
		if ( ! $stream ) {
			return null;
		}
		$raw = '';
		while ( ! feof( $stream ) ) {
			$chunk = fread( $stream, 65536 ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			if ( false === $chunk ) {
				fclose( $stream ); // phpcs:ignore WordPress.WP.AlternativeFunctions
				return null;
			}
			$raw .= $chunk;
			if ( strlen( $raw ) > self::MAX_FILE ) {
				fclose( $stream ); // phpcs:ignore WordPress.WP.AlternativeFunctions
				return null;
			}
		}
		fclose( $stream ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		return $raw;
	}

	/** Logs that hold several runs restart their clock; keep the longest run with increasing time. */
	private static function longest_run( $rows ) {
		$best  = array();
		$run   = array();
		$last  = null;
		foreach ( $rows as $row ) {
			if ( null !== $last && $row[0] < $last ) {
				if ( count( $run ) > count( $best ) ) {
					$best = $run;
				}
				$run = array();
			}
			$run[] = $row;
			$last  = $row[0];
		}
		return count( $run ) > count( $best ) ? $run : $best;
	}

	/** Picks columns from CSV text. Rows with t < 0 are dropped when the first column is time. */
	private static function columns( $csv, $wanted ) {
		if ( empty( $wanted ) || ! is_array( $wanted ) ) {
			return array( 'cols' => array() );
		}
		$wanted = array_values( $wanted );
		$csv    = (string) $csv;
		if ( 0 === strncmp( $csv, "\xEF\xBB\xBF", 3 ) ) {
			$csv = substr( $csv, 3 );
		}
		$fh = fopen( 'php://temp', 'r+b' ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		if ( ! $fh ) {
			return array( 'cols' => array() );
		}
		fwrite( $fh, $csv ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		rewind( $fh );
		$head = null;
		while ( false !== ( $line = fgets( $fh ) ) ) {
			$trimmed = trim( $line );
			if ( '' !== $trimmed ) {
				$head = str_getcsv( $trimmed, ',', '"', '' );
				break;
			}
		}
		$head = is_array( $head ) ? $head : array();
		$idx  = array();
		foreach ( $wanted as $c ) {
			$i = array_search( $c, $head, true );
			if ( false === $i ) {
				fclose( $fh ); // phpcs:ignore WordPress.WP.AlternativeFunctions
				return array( 'error' => sprintf( 'Column "%s" is not in the file.', $c ) );
			}
			$idx[ $c ] = $i;
		}
		$time = in_array( $wanted[0], array( 't', 'time', 'time_s' ), true );
		$rows = array();
		while ( false !== ( $line = fgets( $fh ) ) ) {
			$trimmed = trim( $line );
			if ( '' === $trimmed ) {
				continue;
			}
			$r   = str_getcsv( $trimmed, ',', '"', '' );
			$row = array();
			foreach ( $idx as $c => $i ) {
				$v     = $r[ $i ] ?? '';
				$row[] = is_numeric( $v ) ? (float) $v : null;
			}
			if ( $time && ( null === $row[0] || $row[0] < 0 ) ) {
				continue;
			}
			$rows[] = $row;
		}
		fclose( $fh ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		if ( $time ) {
			$rows = self::longest_run( $rows );
		}
		$step = max( 1, (int) ceil( count( $rows ) / self::MAX_POINTS ) );
		$cols = array_fill_keys( $wanted, array() );
		foreach ( $rows as $k => $row ) {
			if ( $k % $step ) {
				continue;
			}
			foreach ( $wanted as $j => $c ) {
				$cols[ $c ][] = null === $row[ $j ] ? null : round( $row[ $j ], 6 );
			}
		}
		return array( 'cols' => $cols );
	}
}
