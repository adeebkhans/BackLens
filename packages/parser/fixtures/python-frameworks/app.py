import os

import requests
from flask import Flask, jsonify

from db import query

app = Flask(__name__)


@app.route("/users")
def list_users():
    rows = query("select 1")
    data = requests.get(os.environ.get("USERS_URL")).json()
    return jsonify(rows=rows, data=data)


if __name__ == "__main__":
    app.run(debug=True)
