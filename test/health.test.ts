import http from 'http';
import { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { pollUntilHealthy, probeContainerHealth } from '../src/health';

describe( 'probeContainerHealth', () => {
	test( 'returns true when fetch resolves with 200', async () => {
		const fetchImpl = vi.fn().mockResolvedValue( { status: 200 } );

		const result = await probeContainerHealth( 12345, {
			fetchImpl,
			healthPath: '/health',
			timeoutMs: 1000,
		} );

		expect( result ).toBe( true );
		expect( fetchImpl ).toHaveBeenCalledTimes( 1 );
		const [ url ] = fetchImpl.mock.calls[ 0 ];
		expect( url ).toBe( 'http://127.0.0.1:12345/health' );
	} );

	test( 'returns false when fetch resolves with non-200', async () => {
		const fetchImpl = vi.fn().mockResolvedValue( { status: 503 } );

		const result = await probeContainerHealth( 12345, {
			fetchImpl,
			healthPath: '/health',
			timeoutMs: 1000,
		} );

		expect( result ).toBe( false );
	} );

	test( 'returns false when fetch rejects (connection refused)', async () => {
		const fetchImpl = vi.fn().mockRejectedValue( new Error( 'ECONNREFUSED' ) );

		const result = await probeContainerHealth( 12345, {
			fetchImpl,
			healthPath: '/health',
			timeoutMs: 1000,
		} );

		expect( result ).toBe( false );
	} );

	test( 'rejects a redirect without contacting its target', async () => {
		const targetRequest = vi.fn( ( _req, res ) => res.end( 'OK' ) );
		const target = http.createServer( targetRequest );
		await new Promise< void >( resolve => target.listen( 0, '127.0.0.1', resolve ) );
		const targetPort = ( target.address() as AddressInfo ).port;
		const server = http.createServer( ( _req, res ) => {
			res.writeHead( 302, { Location: `http://127.0.0.1:${ targetPort }/redirected` } );
			res.end();
		} );

		try {
			await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
			const { port } = server.address() as AddressInfo;
			const result = await probeContainerHealth( port, {
				fetchImpl: fetch,
				healthPath: '/health',
				timeoutMs: 1000,
			} );

			expect.soft( result ).toBe( false );
			expect( targetRequest ).not.toHaveBeenCalled();
		} finally {
			server.closeAllConnections();
			server.close();
			target.closeAllConnections();
			target.close();
		}
	} );

	test( 'returns false when the server does not answer within timeoutMs', async () => {
		// Accepts the connection and never answers, as a hung container app does.
		const server = http.createServer( () => {} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		const { port } = server.address() as AddressInfo;

		try {
			const result = await probeContainerHealth( port, {
				fetchImpl: fetch,
				healthPath: '/health',
				timeoutMs: 50,
			} );

			expect( result ).toBe( false );
		} finally {
			server.closeAllConnections();
			server.close();
		}
	} );

	test( 'times out each probe after probeTimeoutMs, not the ceiling', async () => {
		// The first request hangs, as a booting app's can; later ones answer 200.
		let requests = 0;
		const server = http.createServer( ( _req, res ) => {
			requests++;
			if ( requests > 1 ) {
				res.end();
			}
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		const { port } = server.address() as AddressInfo;

		try {
			const outcome = await pollUntilHealthy( {
				port,
				fetchImpl: fetch,
				healthPath: '/health',
				intervalMs: 1,
				ceilingMs: 500,
				probeTimeoutMs: 50,
			} );

			expect( outcome ).toBe( 'healthy' );
		} finally {
			server.closeAllConnections();
			server.close();
		}
	} );
} );

describe( 'pollUntilHealthy', () => {
	beforeEach( () => {
		vi.useFakeTimers();
	} );

	afterEach( () => {
		vi.useRealTimers();
	} );

	test( 'resolves with "healthy" on first successful probe', async () => {
		const fetchImpl = vi.fn().mockResolvedValue( { status: 200 } );

		const outcome = await pollUntilHealthy( {
			port: 12345,
			fetchImpl,
			healthPath: '/health',
			intervalMs: 500,
			ceilingMs: 30000,
			probeTimeoutMs: 1000,
		} );

		expect( outcome ).toBe( 'healthy' );
		expect( fetchImpl ).toHaveBeenCalledTimes( 1 );
	} );

	test( 'retries until success', async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce( { status: 503 } )
			.mockResolvedValueOnce( { status: 503 } )
			.mockResolvedValueOnce( { status: 200 } );

		const promise = pollUntilHealthy( {
			port: 12345,
			fetchImpl,
			healthPath: '/health',
			intervalMs: 500,
			ceilingMs: 30000,
			probeTimeoutMs: 1000,
		} );

		// Drain all pending microtasks + timers until the loop completes.
		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect( outcome ).toBe( 'healthy' );
		expect( fetchImpl ).toHaveBeenCalledTimes( 3 );
	} );

	test( 'resolves with "ceiling-exceeded" when ceilingMs elapses without success', async () => {
		const fetchImpl = vi.fn().mockResolvedValue( { status: 503 } );

		const promise = pollUntilHealthy( {
			port: 12345,
			fetchImpl,
			healthPath: '/health',
			intervalMs: 500,
			ceilingMs: 2000,
			probeTimeoutMs: 1000,
		} );

		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect( outcome ).toBe( 'ceiling-exceeded' );
		// ceilingMs=2000 / intervalMs=500 => at least 4 probes, at most 5 including the final attempt
		expect( fetchImpl.mock.calls.length ).toBeGreaterThanOrEqual( 4 );
		expect( fetchImpl.mock.calls.length ).toBeLessThanOrEqual( 5 );
	} );

	test( 'stops polling when aborted', async () => {
		const fetchImpl = vi.fn().mockResolvedValue( { status: 503 } );

		const abort = { aborted: false };
		const promise = pollUntilHealthy( {
			port: 12345,
			fetchImpl,
			healthPath: '/health',
			intervalMs: 500,
			ceilingMs: 30000,
			probeTimeoutMs: 1000,
			shouldAbort: () => abort.aborted,
		} );

		// Let one probe fire, then abort.
		await vi.advanceTimersByTimeAsync( 500 );
		abort.aborted = true;
		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect( outcome ).toBe( 'aborted' );
	} );
} );
