from services import AdminService, UserService


def make() -> UserService:
    return UserService.create()


async def load() -> "AdminService":
    return AdminService(None)


async def run():
    service = make()
    service.get(1)
    make().get(2)
    UserService.ping()
    admin = await load()
    admin.get(3)
    (await load()).get(4)
