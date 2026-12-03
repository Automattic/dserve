import { request as httpRequest, Server } from 'http';
import { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { mockGit } from './fake-git';

const HEAD = '1111111111111111111111111111111111111111';
const SUPERSEDED = '2222222222222222222222222222222222222222';
const TRUNK_BASE = '7777777777777777777777777777777777777777';
const HTTP_GONE = 410;
const TRUNK_BASE_HOURS_AGO = 30;

describe( 'calypso server', () => {
	let server: Server;

	// Requests `path` for `commitHash`, resolving with the response status code.
	function get( path: string, commitHash: string ) {
		return new Promise< number >( ( resolve, reject ) => {
			const { port } = server.address() as AddressInfo;
			const headers = { host: `hash-${ commitHash }.calypso.live` };
			httpRequest( { port, path, headers }, res => {
				res.resume();
				resolve( res.statusCode );
			} )
				.on( 'error', reject )
				.end();
		} );
	}

	beforeEach( async () => {
		vi.resetModules();
		const git = mockGit();
		git.landOnTrunk( TRUNK_BASE, TRUNK_BASE_HOURS_AGO );
		git.push( 'feature', SUPERSEDED );
		git.clone.add( SUPERSEDED );
		git.push( 'feature', HEAD );

		vi.doMock( 'dockerode', () => ( { default: vi.fn( function() {} ) } ) );
		// Handlers past the commit gate use the builder: reaching them fails the request.
		vi.doMock( '../src/builder', () => ( { pendingHashes: new Set() } ) );
		vi.doMock( '../src/logger', () => ( {
			l: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
			ringbuffer: { records: [] },
		} ) );
		vi.doMock( '../src/stats', () => ( { increment: vi.fn(), timing: vi.fn() } ) );

		const { calypsoServer } = await import( '../src/index' );
		await new Promise< void >( resolve => {
			server = calypsoServer.listen( 0, resolve );
		} );
	} );

	afterEach(
		() => new Promise( resolve => ( server ? server.close( resolve ) : resolve( undefined ) ) )
	);

	// Route handlers trust the session commit: the gate must run before them.
	test.each( [ '/status', '/' ] )( 'refuses a superseded commit before %s', async path => {
		expect( await get( path, SUPERSEDED ) ).toBe( HTTP_GONE );
	} );
} );
