import app.services
from app import create_user
from app.services import helper

if __name__ == "__main__":
    create_user("a")
    helper("b")
    app.services.create_user("c")
    sorted([3, 1], key=lambda n: helper(n))
