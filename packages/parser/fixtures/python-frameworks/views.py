from django.shortcuts import render


def profile(request):
    user = request.user.get_username()
    return render(request, "profile.html", {"user": user})
