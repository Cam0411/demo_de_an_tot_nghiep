"""Plain PyMySQL connection, same as the existing project's helper.

The data engine itself uses the SQLAlchemy engine in storage/database.py (pooling, upserts),
built from these SAME environment variables, so both always point at the same database.
Use this helper for ad-hoc scripts that expect a raw DB-API connection.
"""

import os

import pymysql
from dotenv import load_dotenv

load_dotenv()


def get_mysql_connection():
    return pymysql.connect(
        host=os.getenv("MYSQL_HOST", "127.0.0.1"),
        port=int(os.getenv("MYSQL_PORT", "3306")),
        user=os.getenv("MYSQL_USER"),
        password=os.getenv("MYSQL_PASSWORD"),
        database=os.getenv("MYSQL_DATABASE", "data_flow"),
        charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=False,
    )
