import { request as httpRequest, IncomingHttpHeaders, Server } from 'http';
import type { ContainerInfo } from 'dockerode';
import { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { mockGit } from './fake-git';

const HEAD = '1111111111111111111111111111111111111111';
const SUPERSEDED = '2222222222222222222222222222222222222222';
const TRUNK_BASE = '7777777777777777777777777777777777777777';
const HTTP_OK = 200;
const HTTP_GONE = 410;
const HTTP_SERVICE_UNAVAILABLE = 503;
const NOT_READY_RETRY_SECONDS = '2';
const TRUNK_BASE_HOURS_AGO = 30;
const CHROME_ACCEPT =
	'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';

describe( 'calypso server', () => {
	let server: Server;
	let api: typeof import( '../src/api' );
	const proxy = vi.fn( ( _req, res ) => res.end( 'proxied' ) );
	const container: ContainerInfo = {
		Id: 'running-container',
		Image: `dserve-wpcalypso:${ HEAD }`,
		Names: [ '/running_container' ],
		ImageID: 'sha256:local-image',
		State: 'running',
		Status: 'Up',
		Ports: [ { IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 12345, Type: 'tcp' } ],
		Labels: { calypsoEnvironment: 'calypso' },
		Command: 'node server.js',
		Created: Math.floor( Date.now() / 1000 ),
		HostConfig: { NetworkMode: 'bridge' },
		NetworkSettings: { Networks: {} },
		Mounts: [],
	};

	function get( path: string, commitHash = HEAD, accept: string | null = '*/*', env?: string ) {
		return new Promise< { status: number; headers: IncomingHttpHeaders; body: string } >(
			( resolve, reject ) => {
				const { port } = server.address() as AddressInfo;
				const host = env ? `${ env }-hash-${ commitHash }.calypso.live` : `hash-${ commitHash }.calypso.live`;
				const headers = accept === null ? { host } : { host, accept };
				const request = httpRequest( { port, path, headers }, res => {
					let body = '';
					res.setEncoding( 'utf8' );
					res.on( 'data', chunk => ( body += chunk ) );
					res.on( 'error', reject );
					res.on( 'end', () => resolve( { status: res.statusCode, headers: res.headers, body } ) );
				} );
				request.on( 'error', reject );
				request.setTimeout( 1000, () => request.destroy( new Error( 'No response' ) ) );
				request.end();
			}
		);
	}

	beforeEach( async () => {
		vi.resetModules();
		vi.clearAllMocks();
		vi.stubEnv( 'DSERVE_HEALTH_GATE_ENABLED', undefined );
		const git = mockGit();
		git.landOnTrunk( TRUNK_BASE, TRUNK_BASE_HOURS_AGO );
		git.push( 'feature', SUPERSEDED );
		git.clone.add( SUPERSEDED );
		git.push( 'feature', HEAD );

		vi.doMock( 'dockerode', () => ( { default: vi.fn( function() {} ) } ) );
		vi.doMock( 'http-proxy', () => ( {
			default: { createProxyServer: () => ( { web: proxy } ) },
		} ) );
		vi.doMock( '../src/builder', () => ( {
			pendingHashes: new Set(),
			buildQueue: [],
			isBuildInProgress: vi.fn().mockResolvedValue( false ),
			didBuildFail: vi.fn().mockReturnValue( false ),
			addToBuildQueue: vi.fn(),
		} ) );
		vi.doMock( '../src/logger', () => ( {
			l: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
			ringbuffer: { records: [] },
		} ) );
		vi.doMock( '../src/stats', () => ( { increment: vi.fn(), timing: vi.fn() } ) );

		api = await import( '../src/api' );
		const { calypsoServer } = await import( '../src/index' );
		await new Promise< void >( resolve => {
			server = calypsoServer.listen( 0, resolve );
		} );
	} );

	afterEach( async () => {
		vi.unstubAllEnvs();
		if ( server ) {
			await new Promise< void >( ( resolve, reject ) => {
				server.close( error => ( error ? reject( error ) : resolve() ) );
			} );
		}
	} );

	// Route handlers trust the session commit: the gate must run before them.
	test.each( [ '/status', '/' ] )( 'refuses a superseded commit before %s', async path => {
		expect( ( await get( path, SUPERSEDED ) ).status ).toBe( HTTP_GONE );
	} );

	test( 'loads HTML without a Refresh header that drops the query', async () => {
		api.state.containers.set( container.Id, container );

		const response = await get( '/foo?bar=baz', HEAD, CHROME_ACCEPT );

		expect( response.status ).toBe( HTTP_OK );
		expect( response.body ).toContain( 'Starting container' );
		expect( response.body ).toContain( 'window.location.reload()' );
		expect( response.headers.refresh ).toBeUndefined();
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'returns 503 with Retry-After to non-HTML requests while starting', async () => {
		api.state.containers.set( container.Id, container );

		const response = await get( '/' );

		expect( response.status ).toBe( 503 );
		expect( response.headers[ 'retry-after' ] ).toBe( '2' );
		expect( response.body ).toBe( 'Container not ready' );
		expect( api.getContainerAccessTime( 'running_container' ) ).toBeDefined();
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'returns 503 with Retry-After to a request without Accept while starting', async () => {
		api.state.containers.set( container.Id, container );

		const response = await get( '/', HEAD, null );

		expect( response.status ).toBe( HTTP_SERVICE_UNAVAILABLE );
		expect( response.headers[ 'retry-after' ] ).toBe( NOT_READY_RETRY_SECONDS );
		expect( response.body ).toBe( 'Container not ready' );
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'proxies the original URL once the container is healthy', async () => {
		api.state.containers.set( container.Id, container );
		api.markContainerHealthy( container.Id );

		const response = await get( '/foo?bar=baz' );

		expect( response.body ).toBe( 'proxied' );
		expect( proxy.mock.calls[ 0 ][ 0 ].url ).toBe( '/foo?bar=baz' );
	} );

	test( 'reports Starting then Ready as the container becomes healthy', async () => {
		api.state.containers.set( container.Id, container );

		expect( ( await get( '/status' ) ).body ).toBe( 'Starting' );
		api.markContainerHealthy( container.Id );
		expect( ( await get( '/status' ) ).body ).toBe( 'Ready' );
	} );

	test( 'serves each environment from its own container', async () => {
		const jetpack = {
			...container,
			Id: 'jetpack-container',
			Labels: { calypsoEnvironment: 'jetpack' },
		};
		api.state.containers.set( container.Id, container );
		api.state.containers.set( jetpack.Id, jetpack );
		api.markContainerHealthy( container.Id );

		expect( ( await get( '/status' ) ).body ).toBe( 'Ready' );
		expect( ( await get( '/status', HEAD, '*/*', 'jetpack' ) ).body ).toBe( 'Starting' );
		expect( ( await get( '/' ) ).body ).toBe( 'proxied' );
		expect( ( await get( '/', HEAD, '*/*', 'jetpack' ) ).body ).toBe( 'Container not ready' );
	} );

	test( 'does not report Starting for another env\'s container', async () => {
		api.state.containers.set( container.Id, container );
		api.markContainerHealthy( container.Id );
		api.state.localImages = new Map( [ [ container.Image, {} as any ] ] );

		expect( ( await get( '/status', HEAD, '*/*', 'jetpack' ) ).body ).toBe( 'NeedsPriming' );
	} );

	test( 'does not treat another env\'s container as running for this env', async () => {
		api.state.containers.set( container.Id, container );

		const response = await get( '/', HEAD, '*/*', 'jetpack' );

		expect( response.status ).toBe( 200 );
		expect( response.body ).toContain( 'Starting build now' );
	} );
} );
