class BaseRepo:
    def find(self, record_id):
        return self._query(record_id)

    def _query(self, record_id):
        return record_id


class UserRepo(BaseRepo):
    def active(self):
        return self.find(1)
