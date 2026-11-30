"""Start the Fooocus Images API interface using a production WSGI server."""
import argparse
import os

from waitress import serve

from webui import create_app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=os.getenv('PORT', '7865'))
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error('Port must be between 1 and 65535.')
    try:
        app = create_app()
    except ValueError as error:
        parser.error(str(error))
    print(f'Fooocus listening on {args.host}:{args.port}', flush=True)
    serve(app, host=args.host, port=args.port, threads=2, expose_tracebacks=False,
          max_request_body_size=21 * 1024 * 1024)


if __name__ == '__main__':
    main()
