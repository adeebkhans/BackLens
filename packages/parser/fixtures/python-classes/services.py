from typing import Optional

from repos import UserRepo


class Mailer:
    def send(self, to):
        return to


class Audit:
    def __init__(self, sink):
        self.sink = sink

    def record(self, event):
        return event


class UserService:
    cache: "Mailer"

    def __init__(self, repo: UserRepo, mailer: Optional[Mailer] = None):
        self.repo = repo
        self.mailer = mailer or Mailer()
        self.audit = Audit("log")

    @property
    def primary(self) -> UserRepo:
        return self.repo

    def get(self, user_id):
        self.repo.find(user_id)  # inherited from BaseRepo
        self.primary.active()  # property typed by its return annotation
        self.mailer.send(user_id)
        self.cache.send(user_id)  # class-level string annotation
        self.audit.record("get")
        return self._format(user_id)

    def _format(self, value):
        return value

    @classmethod
    def create(cls):
        return cls(UserRepo())

    @staticmethod
    def ping():
        return Mailer().send("ping")


class AdminService(UserService):
    def get(self, user_id):
        super().get(user_id)
        return super()._format(user_id)
