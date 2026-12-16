import type { Request, Response } from 'express';

import renderApp from './app/index';
import { START_TIME } from './constants';

const HTTP_SERVICE_UNAVAILABLE = 503;
const NOT_READY_RETRY_SECONDS = 2;
const startedServerAt = new Date( START_TIME );

export function respondNotReady( req: Request, res: Response ): void {
	if ( ( req.header( 'accept' ) || '' ).includes( 'text/html' ) ) {
		res.type( 'text/html' );
		renderApp( {
			message: 'Starting container, this page will refresh shortly',
			startedServerAt,
		} ).pipe( res );
		return;
	}

	res.set( 'Retry-After', String( NOT_READY_RETRY_SECONDS ) );
	res.status( HTTP_SERVICE_UNAVAILABLE ).type( 'text/plain' ).send( 'Container not ready' );
}
