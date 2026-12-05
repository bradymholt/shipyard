import argparse
import errno
import functools
import shutil
import sys
import http.client
import os
from pathlib import Path

from . import __version__
from .orchestrator import Orchestrator
from .config import CONFIG_FILE, REPO_DIR, load_config
from .github import GitHub
from .server import Handler, Server
from .worktrees import normalize_roots, warn_unavailable_roots

DEFAULT_PORT = 4321
DB_FILE = "shipyard.db"


def data_dir(platform=sys.platform, env=os.environ, home=None):
    home = Path(home or Path.home())
    if platform == "darwin":
        return home / "Library" / "Application Support" / "shipyard"
    return Path(env.get("XDG_DATA_HOME") or home / ".local" / "share") / "shipyard"


DATA_DIR = data_dir()


def db_path(data_dir=DATA_DIR, old_dir=REPO_DIR):
    """The database in the data folder, moved there from the code folder the first time."""
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / DB_FILE
    if (old_dir / DB_FILE).exists() and not path.exists():
        for suffix in ("-journal", "-wal", "-shm", ""):
            if (old_dir / (DB_FILE + suffix)).exists():
                shutil.move(old_dir / (DB_FILE + suffix), data_dir / (DB_FILE + suffix))
        print(f"Moved {DB_FILE} to {data_dir}")
    return path


def parse_args(argv):
    def port_number(value):
        try:
            port = int(value)
        except ValueError as e:
            raise argparse.ArgumentTypeError("must be an integer") from e
        if not 1 <= port <= 65535:
            raise argparse.ArgumentTypeError("must be between 1 and 65535")
        return port

    parser = argparse.ArgumentParser(
        description="Serve Shipyard and discover Git worktrees under one or more folders.")
    parser.add_argument("roots", nargs="*", metavar="ROOT",
                        help=f"folder containing Git clones (overrides {CONFIG_FILE})")
    parser.add_argument("-p", "--port", type=port_number, default=DEFAULT_PORT,
                        help=f"localhost port (default: {DEFAULT_PORT})")
    parser.add_argument("--version", action="version", version=f"Shipyard {__version__}")
    args = parser.parse_args(argv)
    return args.port, args.roots


def is_shipyard(port):
    """Whether the server answering on this localhost port is Shipyard's."""
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        connection.request("HEAD", "/")
        return connection.getresponse().getheader("Server") == Handler.SERVER_NAME
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def bind(port):
    """The server on this port, or exit with a plain message when something holds it."""
    try:
        return Server(("127.0.0.1", port), functools.partial(Handler, directory=str(REPO_DIR)))
    except OSError as e:
        if e.errno != errno.EADDRINUSE:
            sys.exit(f"Can't listen on port {port}: {e.strerror}. Pick another port with --port.")
    if is_shipyard(port):
        sys.exit(f"Shipyard is already running → http://localhost:{port}")
    sys.exit(f"Port {port} is in use by another program. Stop it, or pick another port with --port.")


def main(argv=None):
    port, cli_roots = parse_args(sys.argv[1:] if argv is None else argv)
    # Bind before opening the database or starting anything, so a second copy stops cleanly.
    httpd = bind(port)
    config = load_config()
    # Folders on the command line hold for the run; otherwise the "roots" setting applies,
    # and Shipyard runs without any: the board needs only GitHub.
    database = db_path()
    Handler.orchestrator = Orchestrator(config, normalize_roots(cli_roots), database, github=GitHub(),
                                        first_run_hold=True)
    roots = Handler.orchestrator.roots
    warn_unavailable_roots(roots)
    Handler.orchestrator.move_old_views()
    Handler.session_token = Handler.orchestrator.db.session_token()
    print(f"Shipyard → http://localhost:{port}")
    print(f"Scanning worktrees under: {', '.join(roots)}" if roots else
          "Not scanning any folders yet: add one in Settings (Folders to scan) to open checkouts.")
    launcher = config["launcher"]
    print(f"Opens in: {launcher['name']} via {launcher['mode']}")
    agent = config["agent"]
    if agent:
        print(f"Resumes sessions in: {agent['name']} via {agent['mode']}")
    print("Watching your PRs on GitHub (token from `gh auth token`); state in " + str(database))
    Handler.orchestrator.start()
    print("Press Ctrl+C to stop.")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        Handler.orchestrator.stop()
