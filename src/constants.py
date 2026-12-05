from pathlib import Path

PROJECT_DIR = Path(__file__).parents[1]
DATA_DIR = PROJECT_DIR / "data"
CONFIG_FILE = DATA_DIR / "config.json"

TG_BASE_URL = "https://api.telegram.org/bot"                                                            
TG_BASE_FILE_URL = "https://api.telegram.org/file/bot"
