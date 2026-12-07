from pathlib import Path

PROJECT_DIR = Path(__file__).parents[1]
DATA_DIR = PROJECT_DIR / "data"
CONFIG_FILE = DATA_DIR / "config.json"
AVATARS_DIR = DATA_DIR / "avatars"
DEFAULT_WORKSPACE_ROOT = "~/.local/share/VelaTG/workspace"

TG_BASE_URL = "https://api.telegram.org/bot"                                                            
TG_BASE_FILE_URL = "https://api.telegram.org/file/bot"
