import logging

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S',
)

tg_log = logging.getLogger("telegram.ext.Application")

logging.getLogger("httpx").setLevel(logging.ERROR)
logging.getLogger("httpx2").setLevel(logging.ERROR)