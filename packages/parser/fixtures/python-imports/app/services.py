import json
import app.util as util
from app.util import slugify as slug
from . import audit
from .repo import save


def create_user(name):
    audit.log(name)
    save(slug(name))
    util.slugify(name)
    json.dumps({"name": name})
    print(name)
    return helper(name)


def helper(name):
    def inner():
        return save(name)
    return name.upper(), inner()
